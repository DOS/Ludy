// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS/security & org/session scope-fencing,
// confidential Zalo exclusion, viewer canWriteSign gating, bilingual VI/EN i18n parity
// (<=140-char copy ratchet), 375px mobile >=44px touch-target/wrapping/a11y, and 100% AI-off
// QA suite for eSign Wave 48 (Wave 49E, Slice 168, #12814).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SignSessionMismatchError,
  type PublicSignField,
  type SignEnvelopeSummary,
  type SignTemplateDetail,
  type SignTemplateSummary,
} from '../src/lib/sign-api.ts';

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
      'data-testid': testId,
    }: {
      children?: ReactNode;
      className?: string;
      'data-testid'?: string;
    }) => createElement('a', { href: '#envelope', className, 'data-testid': testId }, children),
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

const { FilingCoverSheetModal } = await import('../src/components/sign/filing-cover-sheet-modal.tsx');
const {
  FILING_COVER_MAX_PARTY_ROWS,
  buildFilingCoverFilename,
  buildFilingCoverQrSvg,
  buildFilingCoverSheetHtml,
  buildFilingCoverSheetModel,
  escapeFilingCoverHtml,
  formatFilingCoverTimestamp,
} = await import('../src/features/sign/filing-cover-sheet.ts');

const { BatchReminderDrawer } = await import('../src/components/sign/batch-reminder-drawer.tsx');
const {
  buildBatchReminderChecklist,
  buildBatchReminderItems,
  buildBatchReminderMessage,
  computeDaysWaiting,
  dispatchScopedBatchEmailReminders,
  isBatchRemindableEnvelope,
  sanitizeBatchReminderText,
  shouldInvalidateBatchReminderSession,
} = await import('../src/features/sign/batch-reminder-composer.ts');

const { TemplateQuickPreviewModal } = await import(
  '../src/components/sign/template-quick-preview-modal.tsx'
);
const {
  buildTemplateQuickPreview,
  classifyVnSmeChecklistCategory,
  mapFieldTypeToPreviewCategory,
} = await import('../src/features/sign/template-quick-preview.ts');

const { SignerPreSignChecklistBar } = await import(
  '../src/components/sign/signer-presign-checklist-bar.tsx'
);
const {
  SIGNER_READABILITY_SCALES,
  buildSignerPreSignChecklistState,
  getReadabilityScaleClassName,
  normalizeReadabilityScale,
  toggleReadabilityScale,
} = await import('../src/features/sign/signer-presign-checklist.ts');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const NOW_MS = Date.parse('2026-12-25T10:00:00.000Z');
const VALID_SHA_A = 'a'.repeat(64);
const VALID_SHA_B = 'b'.repeat(64);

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
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeEnvelopeSummary(
  overrides: Partial<SignEnvelopeSummary> & { id: string },
): SignEnvelopeSummary {
  return {
    title: 'Hợp đồng cung cấp dịch vụ 2026',
    status: 'sent',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: null,
    certificateCode: null,
    pageCount: 3,
    expiresAt: '2027-01-05T10:00:00.000Z',
    sentAt: '2026-12-20T09:00:00.000Z',
    completedAt: null,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    signerSummary: { total: 2, signed: 1, waitingForMe: false },
    recipients: [
      {
        displayName: 'Nguyễn Văn An',
        initials: 'NA',
        status: 'viewed',
        signerRole: 'signer',
        viewedAt: '2026-12-21T03:00:00.000Z',
        signedAt: null,
      },
      {
        displayName: 'Trần Thị Bình',
        initials: 'TB',
        status: 'signed',
        signerRole: 'signer',
        viewedAt: '2026-12-20T10:00:00.000Z',
        signedAt: '2026-12-20T10:15:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeTemplateSummary(overrides?: Partial<SignTemplateSummary>): SignTemplateSummary {
  return {
    id: 'tpl-sme-48c',
    title: 'Hợp đồng dịch vụ SME 2026',
    description: 'Mẫu hợp đồng dịch vụ chuẩn cho doanh nghiệp nhỏ tại Việt Nam.',
    routingMode: 'sequential',
    subject: 'Mời ký hợp đồng {{company_name}}',
    message: 'Vui lòng kiểm tra thông tin trước khi ký.',
    expiresInHours: 168,
    status: 'active',
    inspectStatus: 'passed',
    inspectError: null,
    pageCount: 4,
    documentCount: 1,
    roleCount: 3,
    nonCcRoleCount: 2,
    fieldCount: 5,
    mergeVariables: ['mst', 'dia_chi', 'contract_value', 'items.unit_price'],
    directLink: {
      enabled: true,
      requireEmailOtp: false,
      lastRotatedAt: null,
    },
    version: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  };
}

function makeTemplateDetail(overrides?: Partial<SignTemplateDetail>): SignTemplateDetail {
  return {
    template: {
      id: 'tpl-sme-48c',
      title: 'Hợp đồng dịch vụ SME 2026',
      description: 'Mẫu hợp đồng dịch vụ chuẩn cho doanh nghiệp nhỏ tại Việt Nam.',
      routingMode: 'sequential',
      subject: 'Mời ký hợp đồng {{company_name}}',
      message: 'Vui lòng kiểm tra thông tin trước khi ký.',
      expiresInHours: 168,
      status: 'active',
      inspectStatus: 'passed',
      inspectError: null,
      sourceFileId: 'file-1',
      sourceSha256: VALID_SHA_A,
      mergeVariables: ['mst', 'dia_chi', 'contract_value', 'custom_clause'],
      pageCount: 4,
      pageDimensions: null,
      version: 3,
      archivedAt: null,
      createdBy: 'user-1',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
    },
    roles: [
      {
        id: 'role-2',
        roleKey: 'r2',
        signerRole: 'signer',
        roleLabel: 'Giám đốc Bên A',
        routingOrder: 2,
        deliveryMode: 'email',
        requireEmailOtp: true,
        fixedUserId: 'user-director',
      },
      {
        id: 'role-cc',
        roleKey: 'r3',
        signerRole: 'cc',
        roleLabel: 'Kế toán lưu hồ sơ',
        routingOrder: 3,
        deliveryMode: 'email',
        requireEmailOtp: false,
        fixedUserId: null,
      },
      {
        id: 'role-1',
        roleKey: 'r1',
        signerRole: 'signer',
        roleLabel: 'Đại diện Khách hàng',
        routingOrder: 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ],
    fields: [
      {
        id: 'f-1',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'signature',
        pageNumber: 4,
        xNorm: 0.1,
        yNorm: 0.7,
        wNorm: 0.25,
        hNorm: 0.08,
        label: 'Chữ ký Bên B',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-2',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'initials',
        pageNumber: 1,
        xNorm: 0.8,
        yNorm: 0.9,
        wNorm: 0.1,
        hNorm: 0.04,
        label: 'Ký nháy trang 1',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-3',
        templateRoleId: 'role-1',
        roleKey: 'r1',
        fieldType: 'text',
        fieldKey: 'so_cccd',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.3,
        hNorm: 0.04,
        label: 'Số CCCD người đại diện',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-4',
        templateRoleId: 'role-2',
        roleKey: 'r2',
        fieldType: 'stamp',
        pageNumber: 4,
        xNorm: 0.6,
        yNorm: 0.7,
        wNorm: 0.2,
        hNorm: 0.1,
        label: 'Con dấu công ty',
        required: true,
        fontSizePt: null,
      },
      {
        id: 'f-5',
        templateRoleId: 'role-2',
        roleKey: 'r2',
        fieldType: 'date',
        pageNumber: 4,
        xNorm: 0.6,
        yNorm: 0.82,
        wNorm: 0.2,
        hNorm: 0.04,
        label: 'Ngày ký',
        required: false,
        fontSizePt: null,
      },
    ],
    directLink: null,
    ...overrides,
  };
}

function makeCeremonyFields(): readonly PublicSignField[] {
  return [
    {
      id: 'f-p1-name',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.2,
      wNorm: 0.25,
      hNorm: 0.05,
      label: 'Họ và tên',
      required: true,
    },
    {
      id: 'f-p1-note',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.35,
      wNorm: 0.25,
      hNorm: 0.05,
      label: 'Ghi chú tùy chọn',
      required: false,
    },
    {
      id: 'f-p2-sig',
      fieldType: 'signature',
      pageNumber: 2,
      xNorm: 0.2,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      label: 'Chữ ký Bên B',
      required: true,
    },
  ];
}

describe('Wave 49E QA (1): A4 Physical Filing Cover Sheet (48A, #12779) XSS escaping, ICT, QR & 13-digit MST normalization (#12814)', () => {
  it('normalizes 10/13-digit MSTs, formats ICT timestamps, caps party rows, builds inline QR SVG, and escapes XSS in A4 HTML', () => {
    expect(escapeFilingCoverHtml('<script>"a"&\'b\'</script>')).toBe(
      '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;',
    );

    const ictVi = formatFilingCoverTimestamp('2026-12-25T04:30:00.000Z', 'vi');
    const ictEn = formatFilingCoverTimestamp('2026-12-25T04:30:00.000Z', 'en');
    expect(ictVi).toContain('11:30');
    expect(ictEn).toContain('11:30');
    expect(formatFilingCoverTimestamp('invalid-iso', 'vi')).toBeNull();

    expect(
      buildFilingCoverFilename('Hợp đồng Đại lý 2026', 'SIGN-2026-001', '2026-12-25T04:30:00.000Z'),
    ).toBe('phieu-luu-ho-so-sign-2026-001-hop-dong-dai-ly-2026-2026-12-25.html');

    const qrSvg = buildFilingCoverQrSvg(
      `https://app.ludy.vn/sign/verify#sha256=${VALID_SHA_A}`,
      'QR <script>alert(1)</script>',
    );
    expect(qrSvg).not.toBeNull();
    expect(qrSvg).toContain('<svg ');
    expect(qrSvg).toContain('role="img"');
    expect(qrSvg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(qrSvg).not.toContain('<script>');
    expect(buildFilingCoverQrSvg('', 'QR')).toBeNull();

    // 12 parties test: sorted by routingOrder, capped to 10 (omittedPartiesCount = 2),
    // with 13-digit MST normalization (0100109107001 -> 0100109107-001), field MST fallback, and roleLabel MST fallback.
    const twelveParties = Array.from({ length: 12 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      name: idx === 11 ? 'Nguyễn Văn An <script>alert(1)</script>' : `Bên ký ${idx + 1}`,
      roleLabel: idx === 1 ? 'Bên B (MST 0312345678002)' : idx === 2 ? 'Bên C' : `Vai trò ${idx + 1}`,
      signerRole: 'signer',
      routingOrder: 12 - idx,
      signedAt: '2026-12-25T04:30:00.000Z',
      taxId: idx === 11 ? '0100109107001' : null,
    }));

    const model = buildFilingCoverSheetModel({
      envelope: {
        id: 'env-48a',
        title: 'Hợp đồng mua bán <img src=x onerror=alert(1)>',
        status: 'completed',
        certificateCode: 'sign-2026-048a',
        sealedSha256: VALID_SHA_A,
        sourceSha256: VALID_SHA_B,
        completedAt: '2026-12-25T04:30:00.000Z',
        pageCount: 6,
        sealStatus: 'sealed',
      },
      parties: twelveParties,
      fields: [
        {
          signerId: 'p-3',
          fieldKey: 'ma_so_thue',
          label: 'Mã số thuế',
          valueText: '0100109107-003',
        },
      ],
      orgName: 'Công ty TNHH Bình An <script>evil()</script>',
      orgTaxId: '0100109107009',
      origin: 'https://app.ludy.vn',
      locale: 'vi',
      archive: {
        binderCode: 'ACC-2026-Q4 <b>bold</b>',
        shelfLocation: 'Tủ A2 - Kệ 3',
        keeperNote: 'Kế toán trưởng lưu bản gốc\nLink ký https://app.ludy.vn/-/sign#token=secret-tok',
      },
      generatedAtIso: '2026-12-25T05:00:00.000Z',
    });

    expect(model.contractCode).toBe('SIGN-2026-048A');
    expect(model.orgTaxId).toBe('0100109107-009');
    expect(model.documentSha256).toBe(VALID_SHA_A);
    expect(model.sha256Source).toBe('sealed');
    expect(model.qr).not.toBeNull();
    expect(model.totalParties).toBe(12);
    expect(model.parties).toHaveLength(FILING_COVER_MAX_PARTY_ROWS);
    expect(model.omittedPartiesCount).toBe(2);
    expect(model.parties[0]?.order).toBe(1);
    expect(model.parties.find((p) => p.id === 'p-3')?.taxId).toBe('0100109107-003');

    // Verify 13-digit MST normalization for direct taxId and roleLabel fallback on a 3-party model.
    const smallModel = buildFilingCoverSheetModel({
      envelope: {
        id: 'env-48a-small',
        title: 'HĐ Kiểm tra MST',
        status: 'completed',
        sealedSha256: VALID_SHA_A,
      },
      parties: [
        { id: 'p-direct', name: 'Bên A', roleLabel: 'Bên A', routingOrder: 1, taxId: '0100109107001' },
        { id: 'p-role', name: 'Bên B', roleLabel: 'Bên B (MST 0312345678-002)', routingOrder: 2 },
        { id: 'p-field', name: 'Bên C', roleLabel: 'Bên C', routingOrder: 3 },
      ],
      fields: [{ signerId: 'p-field', label: 'Mã số thuế', valueText: '0100109107003' }],
      locale: 'vi',
      origin: 'https://app.ludy.vn',
      generatedAtIso: '2026-12-25T05:00:00.000Z',
    });
    expect(smallModel.parties[0]?.taxId).toBe('0100109107-001');
    expect(smallModel.parties[1]?.role).toBe('Bên B');
    expect(smallModel.parties[1]?.taxId).toBe('0312345678-002');
    expect(smallModel.parties[2]?.taxId).toBe('0100109107-003');

    const html = buildFilingCoverSheetHtml(model);
    expect(html).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(html).toContain('(GMT+7)');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<b>bold</b>');
    expect(html).not.toContain('secret-tok');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });
});

describe('Wave 49E QA (2): Batch Reminder Composer (48B, #12780) org/session scope fencing & confidential Zalo exclusion (#12814)', () => {
  it('excludes confidential and expired envelopes from Zalo checklists and enforces #12657 org/session abort fencing', async () => {
    expect(isBatchRemindableEnvelope({ status: 'sent' })).toBe(true);
    expect(isBatchRemindableEnvelope({ status: 'in_progress' })).toBe(true);
    expect(isBatchRemindableEnvelope({ status: 'draft' })).toBe(false);
    expect(isBatchRemindableEnvelope({ status: 'completed' })).toBe(false);

    expect(sanitizeBatchReminderText('  HĐ {secret}\r\n\t2026  ')).toBe('HĐ secret 2026');
    expect(computeDaysWaiting('2026-12-20T10:00:00.000Z', null, NOW_MS)).toBe(5);
    expect(computeDaysWaiting('2026-12-28T10:00:00.000Z', null, NOW_MS)).toBe(0);

    // Same-session SIGNED_IN / TOKEN_REFRESHED must not abort; SIGNED_OUT or session switch MUST abort.
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldInvalidateBatchReminderSession('TOKEN_REFRESHED', 'sess-1', 'sess-1')).toBe(false);
    expect(shouldInvalidateBatchReminderSession('SIGNED_OUT', null, 'sess-1')).toBe(true);
    expect(shouldInvalidateBatchReminderSession('SIGNED_IN', 'sess-2', 'sess-1')).toBe(true);

    const regularEnv = makeEnvelopeSummary({
      id: 'env-regular',
      title: 'HĐ cung cấp thiết bị',
      sentAt: '2026-12-20T09:00:00.000Z',
    });
    const confidentialHrEnv = makeEnvelopeSummary({
      id: 'env-hr-conf',
      title: 'Hợp đồng lao động mật',
      sourceKind: 'hr_contract',
      sentAt: '2026-12-19T09:00:00.000Z',
    });
    const confidentialMinutesEnv = makeEnvelopeSummary({
      id: 'env-min-conf',
      title: 'Biên bản họp HĐQT mật',
      sourceKind: 'meeting_minutes',
      sentAt: '2026-12-21T09:00:00.000Z',
    });
    const expiredEnv = makeEnvelopeSummary({
      id: 'env-expired',
      title: 'HĐ đã hết hạn',
      sentAt: '2026-12-18T09:00:00.000Z',
      expiresAt: '2026-12-24T00:00:00.000Z',
    });

    const items = buildBatchReminderItems(
      [regularEnv, confidentialHrEnv, confidentialMinutesEnv, expiredEnv, regularEnv],
      NOW_MS,
    );
    expect(items).toHaveLength(4);
    expect(items[0]?.envelopeId).toBe('env-expired');
    expect(items.find((i) => i.envelopeId === 'env-hr-conf')?.isConfidential).toBe(true);
    expect(items.find((i) => i.envelopeId === 'env-min-conf')?.isConfidential).toBe(true);

    const viMsg = buildBatchReminderMessage(items.find((i) => i.envelopeId === 'env-regular')!, {
      tone: 'urgent',
      locale: 'vi',
      senderOrgName: 'Công ty Bình An',
    });
    expect(viMsg).toContain('HĐ cung cấp thiết bị');
    expect(viMsg).not.toMatch(/[\u2013\u2014]/);

    // Combined Zalo/SMS checklist must exclude BOTH confidential envelopes and expired envelopes.
    const checklist = buildBatchReminderChecklist(items, {
      tone: 'polite',
      locale: 'vi',
      senderOrgName: 'Công ty Bình An',
    });
    expect(checklist).toContain('HĐ cung cấp thiết bị');
    expect(checklist).not.toContain('Hợp đồng lao động mật');
    expect(checklist).not.toContain('Biên bản họp HĐQT mật');
    expect(checklist).not.toContain('HĐ đã hết hạn');

    // Scope fencing #1: org switch mid-batch aborts remaining envelopes before any write.
    let scopeCurrent = true;
    const getEnvelopeSpy = vi.fn(async (id: string) => {
      if (id === 'env-1') {
        return {
          signers: [
            { id: 's-1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 'a@example.com' },
          ],
        };
      }
      return { signers: [] };
    });
    const remindSpy = vi.fn(async () => {
      scopeCurrent = false;
      return {};
    });

    const orgSwitchResult = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-1', 'env-2', 'env-3'],
      targetSlug: 'org-a',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => scopeCurrent,
      getEnvelope: getEnvelopeSpy,
      remindEnvelope: remindSpy,
    });
    expect(orgSwitchResult.aborted).toBe(true);
    expect(orgSwitchResult.abortedBySessionError).toBe(false);
    expect(orgSwitchResult.sentCount).toBe(1);
    expect(orgSwitchResult.abortedCount).toBe(2);
    expect(getEnvelopeSpy).toHaveBeenCalledTimes(1);
    expect(getEnvelopeSpy).toHaveBeenCalledWith('env-1', 'org-a', 'sess-1');
    expect(remindSpy).toHaveBeenCalledWith('env-1', undefined, undefined, 'org-a', 'sess-1');

    // Scope fencing #2: SignSessionMismatchError aborts immediately with abortedBySessionError=true.
    const sessionRemindSpy = vi.fn(async () => {
      throw new SignSessionMismatchError();
    });
    const sessionAbortResult = await dispatchScopedBatchEmailReminders({
      envelopeIds: ['env-a', 'env-b'],
      targetSlug: 'org-a',
      expectedSessionId: 'sess-1',
      isScopeCurrent: () => true,
      getEnvelope: async () => ({
        signers: [
          { id: 's-1', signerRole: 'signer', status: 'pending', deliveryMode: 'email', email: 'a@example.com' },
        ],
      }),
      remindEnvelope: sessionRemindSpy,
    });
    expect(sessionAbortResult.aborted).toBe(true);
    expect(sessionAbortResult.abortedBySessionError).toBe(true);
    expect(sessionAbortResult.abortedCount).toBe(2);
    expect(sessionRemindSpy).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 49E QA (3): Template Quick-Preview (48C, #12781) SME variable checklist & viewer canWriteSign gating (#12814)', () => {
  it('classifies Vietnam SME variables, orders roles/fields deterministically, and hides CTA for read-only viewers', () => {
    expect(mapFieldTypeToPreviewCategory('signature')).toBe('signature');
    expect(mapFieldTypeToPreviewCategory('initials')).toBe('initials');
    expect(mapFieldTypeToPreviewCategory('stamp')).toBe('stamp');
    expect(mapFieldTypeToPreviewCategory('date')).toBe('date');
    expect(mapFieldTypeToPreviewCategory('text')).toBe('text');
    expect(mapFieldTypeToPreviewCategory('checkbox')).toBe('other');

    expect(classifyVnSmeChecklistCategory('mst')).toBe('vn_mst');
    expect(classifyVnSmeChecklistCategory('so_cccd')).toBe('vn_cccd');
    expect(classifyVnSmeChecklistCategory('dia_chi_tru_so')).toBe('vn_address');
    expect(classifyVnSmeChecklistCategory('contract_value')).toBe('contract_value');
    expect(classifyVnSmeChecklistCategory('so_ngay_thanh_toan')).toBe('custom');
    expect(classifyVnSmeChecklistCategory('gia_tri_bang_chu')).toBe('custom');

    const summary = makeTemplateSummary();
    const detail = makeTemplateDetail();
    const preview = buildTemplateQuickPreview({ summary, detail });

    expect(preview.hasDetail).toBe(true);
    expect(preview.canUseTemplate).toBe(true);
    expect(preview.sequentialStepCount).toBe(2);
    expect(preview.roles.map((r) => ({ key: r.roleKey, step: r.stepNumber }))).toEqual([
      { key: 'r1', step: 1 },
      { key: 'r2', step: 2 },
      { key: 'r3', step: null },
    ]);
    expect(preview.fieldSummary.totalFields).toBe(5);
    expect(preview.fieldSummary.requiredFields).toBe(4);
    expect(preview.fieldSummary.optionalFields).toBe(1);
    expect(preview.fieldSummary.byCategory.signature).toBe(1);
    expect(preview.fieldSummary.byCategory.stamp).toBe(1);
    expect(preview.coreVnSmeDetectedCount).toBe(4);
    // Line-item `items.*` variables must be excluded; core VN SME variables sorted first.
    expect(preview.variableChecklist.some((v) => v.rawKey.includes('items.'))).toBe(false);
    expect(preview.variableChecklist.slice(0, 4).every((v) => v.isCoreVnSme)).toBe(true);

    // Mismatched detail template ID falls back cleanly to summary-only mode.
    const mismatched = buildTemplateQuickPreview({
      summary,
      detail: { ...detail, template: { ...detail.template, id: 'other-tpl-id' } },
    });
    expect(mismatched.hasDetail).toBe(false);

    // Viewer canWriteSign gating: canWrite=false hides "Use this template" CTA completely.
    const viewerHtml = renderLocaleStrict(
      h(TemplateQuickPreviewModal, {
        open: true,
        onOpenChange: vi.fn(),
        template: summary,
        detail,
        canWrite: false,
        onUseTemplate: vi.fn(),
      }),
      'vi',
    );
    expect(viewerHtml).toContain('sign-tpl-quick-preview-modal');
    expect(viewerHtml).toContain('sign-tpl-quick-preview-close-btn');
    expect(viewerHtml).not.toContain('sign-tpl-quick-preview-use-btn');

    // Writer on active template sees enabled CTA; writer on archived template sees disabled CTA + notice.
    const writerHtml = renderLocaleStrict(
      h(TemplateQuickPreviewModal, {
        open: true,
        onOpenChange: vi.fn(),
        template: summary,
        detail,
        canWrite: true,
        onUseTemplate: vi.fn(),
      }),
      'vi',
    );
    expect(writerHtml).toContain('sign-tpl-quick-preview-use-btn');

    const archivedHtml = renderLocaleStrict(
      h(TemplateQuickPreviewModal, {
        open: true,
        onOpenChange: vi.fn(),
        template: makeTemplateSummary({ status: 'archived' }),
        detail: { ...detail, template: { ...detail.template, status: 'archived' } },
        canWrite: true,
        onUseTemplate: vi.fn(),
      }),
      'en',
    );
    expect(archivedHtml).toContain('Archived templates cannot be used to create new envelopes.');
    expect(archivedHtml).toMatch(/disabled=""[^>]*data-testid="sign-tpl-quick-preview-use-btn"|data-testid="sign-tpl-quick-preview-use-btn"[^>]*disabled=""/);
  });
});

describe('Wave 49E QA (4): External Signer Pre-Sign Checklist Bar (48D, #12782) jump-to-next, 100%/125% zoom & zero org PII (#12814)', () => {
  it('tracks progress, jumps to next incomplete field, toggles 100%/125% zoom cleanly, and leaks zero internal org PII', () => {
    expect(SIGNER_READABILITY_SCALES).toEqual([100, 125]);
    expect(normalizeReadabilityScale(125)).toBe(125);
    expect(normalizeReadabilityScale('125')).toBe(125);
    expect(normalizeReadabilityScale(150)).toBe(100);
    expect(normalizeReadabilityScale(undefined)).toBe(100);
    expect(toggleReadabilityScale(100)).toBe(125);
    expect(toggleReadabilityScale(125)).toBe(100);
    expect(getReadabilityScaleClassName(100)).toBe('');
    expect(getReadabilityScaleClassName(125)).toContain('text-[1.25rem]');
    expect(getReadabilityScaleClassName(125)).not.toContain('\\:');

    const fields = makeCeremonyFields();

    // Incomplete state: 0/2 complete, jumps to page 1 field first, then advances to page 2 from currentFieldId.
    const initial = buildSignerPreSignChecklistState({
      fields,
      answers: {},
      readabilityScale: 100,
    });
    expect(initial.totalRequired).toBe(2);
    expect(initial.completedRequired).toBe(0);
    expect(initial.remainingRequired).toBe(2);
    expect(initial.allRequiredCompleted).toBe(false);
    expect(initial.canJumpToNext).toBe(true);
    expect(initial.nextField?.id).toBe('f-p1-name');
    expect(initial.nextFieldPageNumber).toBe(1);

    const jumpedNext = buildSignerPreSignChecklistState({
      fields,
      answers: {},
      currentFieldId: 'f-p1-name',
      readabilityScale: 125,
    });
    expect(jumpedNext.nextField?.id).toBe('f-p2-sig');
    expect(jumpedNext.nextFieldPageNumber).toBe(2);
    expect(jumpedNext.isZoomed).toBe(true);

    // Completed state: 2/2 complete, canJumpToNext=false.
    const done = buildSignerPreSignChecklistState({
      fields,
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Minh An' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      },
      readabilityScale: 125,
    });
    expect(done.allRequiredCompleted).toBe(true);
    expect(done.remainingRequired).toBe(0);
    expect(done.needsFixCount).toBe(0);
    expect(done.canJumpToNext).toBe(false);

    // Invalid optional field passed via incompleteFields surfaces needsFixCount=1 and keeps jump enabled.
    const needsFix = buildSignerPreSignChecklistState({
      fields,
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Minh An' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      },
      incompleteFields: [fields[1]!],
    });
    expect(needsFix.remainingRequired).toBe(0);
    expect(needsFix.needsFixCount).toBe(1);
    expect(needsFix.allRequiredCompleted).toBe(false);
    expect(needsFix.canJumpToNext).toBe(true);

    // Approver ceremony never renders field jump CTA.
    const approverState = buildSignerPreSignChecklistState({
      fields,
      answers: {},
      isApproverCeremony: true,
    });
    expect(approverState.canJumpToNext).toBe(false);

    // Zero internal org PII in rendered bar HTML.
    const barHtml = renderLocaleStrict(
      h(SignerPreSignChecklistBar, {
        state: initial,
        onJumpNext: vi.fn(),
        onToggleReadabilityScale: vi.fn(),
      }),
      'vi',
    );
    expect(barHtml).toContain('data-readability-scale="100"');
    expect(barHtml).not.toContain('org_id');
    expect(barHtml).not.toContain('createdBy');
    expect(barHtml).not.toContain('internalNote');
  });
});

describe('Wave 49E QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 48A-48D (#12814)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave48Subtrees = [
      'sign.filingCover',
      'sign.batchReminder',
      'sign.templates.quickPreview',
      'sign.ceremony.presignChecklist',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave48Subtrees) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      const enKeys = Object.keys(enLeaves).sort();

      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(enKeys);
      expect(viKeys.length, `Expected non-empty subtree ${subtreePath}`).toBeGreaterThan(0);

      for (const key of viKeys) {
        const label = `${subtreePath}.${key}`;
        const viVal = viLeaves[key]!;
        const enVal = enLeaves[key]!;
        expect(viVal.trim().length, `Empty VI value at ${label}`).toBeGreaterThan(0);
        expect(enVal.trim().length, `Empty EN value at ${label}`).toBeGreaterThan(0);
        expect(viVal.length, `VI copy ratchet (>140 chars) exceeded at ${label}: ${viVal}`).toBeLessThanOrEqual(140);
        expect(enVal.length, `EN copy ratchet (>140 chars) exceeded at ${label}: ${enVal}`).toBeLessThanOrEqual(140);
        expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${label}`).toEqual(
          extractIcuPlaceholders(enVal),
        );
        expect(viVal, `Em/en dash found in VI ${label}`).not.toMatch(/[\u2013\u2014]/);
        expect(enVal, `Em/en dash found in EN ${label}`).not.toMatch(/[\u2013\u2014]/);
        totalVerifiedKeys += 1;
      }
    }

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(135);
  });
});

describe('Wave 49E QA (6): 375px Mobile >=44px touch-target, wrapping, paired labels & XSS checks in VI and EN (#12814)', () => {
  it('verifies >=44px (min-h-11) buttons, [overflow-wrap:anywhere], min-w-0, paired labels, zero Intl errors, and zero XSS across Wave 48A-48D', () => {
    const xssTitle = 'SuperLongUnbrokenContractTitle2026 <script>alert(1)</script>';
    const xssCompany = 'SuperLongUnbrokenCompanyName2026 <script>alert(1)</script>';
    const templateSummary = makeTemplateSummary({ title: xssTitle, description: xssCompany });
    const templateDetail = makeTemplateDetail({
      template: {
        ...makeTemplateDetail().template,
        title: xssTitle,
        description: xssCompany,
      },
    });
    const checklistIncomplete = buildSignerPreSignChecklistState({
      fields: makeCeremonyFields(),
      answers: {},
      readabilityScale: 100,
    });
    const checklistDone = buildSignerPreSignChecklistState({
      fields: makeCeremonyFields(),
      answers: {
        'f-p1-name': { valueText: 'Nguyễn Minh An' },
        'f-p2-sig': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      },
      readabilityScale: 125,
    });

    const surfaces: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      checkLabels: boolean;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'FilingCoverSheetModal (A4 cover + archive form + QR)',
        element: h(FilingCoverSheetModal, {
          open: true,
          onOpenChange: vi.fn(),
          envelope: {
            id: 'env-48a-ssr',
            title: xssTitle,
            status: 'completed',
            certificateCode: 'SIGN-2026-048A',
            sealedSha256: VALID_SHA_A,
            completedAt: '2026-12-25T04:30:00.000Z',
            pageCount: 4,
            sealStatus: 'sealed',
          },
          parties: [
            {
              id: 'p-1',
              name: `Nguyễn Minh An ${xssTitle}`,
              roleLabel: 'Bên A (MST 0100109107001)',
              routingOrder: 1,
              signedAt: '2026-12-25T04:30:00.000Z',
            },
          ],
          orgName: xssCompany,
          orgTaxId: '0100109107',
          origin: 'https://app.ludy.vn',
          generatedAtIso: '2026-12-25T05:00:00.000Z',
        }),
        minButtons: 3,
        checkLabels: true,
        requiredMarkers: [
          'sign-filing-cover-modal',
          'sign-filing-cover-form',
          'sign-filing-cover-preview',
          'sign-filing-cover-qr-svg',
          'sign-filing-cover-print-btn',
          'sign-filing-cover-download-btn',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'BatchReminderDrawer (regular + confidential + writer controls)',
        element: h(BatchReminderDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          slug: 'acme',
          orgName: xssCompany,
          canWriteSign: true,
          nowMs: NOW_MS,
          envelopes: [
            makeEnvelopeSummary({ id: 'env-reg', title: xssTitle }),
            makeEnvelopeSummary({
              id: 'env-conf',
              title: 'HĐLĐ mật',
              sourceKind: 'hr_contract',
              sentAt: '2026-12-19T09:00:00.000Z',
            }),
          ],
        }),
        minButtons: 6,
        checkLabels: false,
        requiredMarkers: [
          'sign-batch-reminder-drawer',
          'sign-batch-reminder-tone-polite',
          'sign-batch-reminder-tone-urgent',
          'sign-batch-reminder-copy-all-btn',
          'sign-batch-reminder-send-all-email-btn',
          'sign-batch-reminder-confidential-env-conf',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'TemplateQuickPreviewModal (writer with full detail + SME checklist)',
        element: h(TemplateQuickPreviewModal, {
          open: true,
          onOpenChange: vi.fn(),
          template: templateSummary,
          detail: templateDetail,
          canWrite: true,
          onUseTemplate: vi.fn(),
        }),
        minButtons: 2,
        checkLabels: false,
        requiredMarkers: [
          'sign-tpl-quick-preview-modal',
          'sign-tpl-preview-roles-list',
          'sign-tpl-preview-fields-grid',
          'sign-tpl-preview-checklist-list',
          'sign-tpl-preview-vn-sme-badge',
          'sign-tpl-quick-preview-use-btn',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'SignerPreSignChecklistBar (incomplete + jump + 100% zoom)',
        element: h(SignerPreSignChecklistBar, {
          state: checklistIncomplete,
          onJumpNext: vi.fn(),
          onToggleReadabilityScale: vi.fn(),
        }),
        minButtons: 4,
        checkLabels: false,
        requiredMarkers: [
          'signer-presign-checklist-bar',
          'presign-checklist-counter',
          'presign-checklist-jump-btn',
          'presign-checklist-zoom-100',
          'presign-checklist-zoom-125',
          'presign-checklist-seal-toggle',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'SignerPreSignChecklistBar (all done + 125% zoom)',
        element: h(SignerPreSignChecklistBar, {
          state: checklistDone,
          onJumpNext: vi.fn(),
          onToggleReadabilityScale: vi.fn(),
        }),
        minButtons: 3,
        checkLabels: false,
        requiredMarkers: [
          'signer-presign-checklist-bar',
          'data-readability-scale="125"',
          'presign-checklist-counter',
          'presign-checklist-zoom-125',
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

    // Targeted element-level 375px min-w-0 regression checks across all 4 Wave 48 root surfaces.
    const filingHtml = renderLocaleStrict(surfaces[0]!.element, 'vi');
    expect(
      filingHtml.match(/<div[^>]*data-testid="sign-filing-cover-modal"[^>]*>/)?.[0] ?? '',
    ).toContain('min-w-0');

    const batchHtml = renderLocaleStrict(surfaces[1]!.element, 'vi');
    expect(
      batchHtml.match(/<div[^>]*data-testid="sign-batch-reminder-drawer"[^>]*>/)?.[0] ?? '',
    ).toContain('min-w-0');
    // Confidential envelope must never render a Zalo copy button.
    expect(batchHtml).not.toContain('sign-batch-reminder-copy-env-conf');

    const previewHtml = renderLocaleStrict(surfaces[2]!.element, 'vi');
    expect(
      previewHtml.match(/<div[^>]*data-testid="sign-tpl-quick-preview-modal"[^>]*>/)?.[0] ?? '',
    ).toContain('min-w-0');

    const barHtml = renderLocaleStrict(surfaces[3]!.element, 'vi');
    expect(
      barHtml.match(/<section[^>]*data-testid="signer-presign-checklist-bar"[^>]*>/)?.[0] ?? '',
    ).toContain('min-w-0');
  });
});

describe('Wave 49E QA (7): 100% AI-off deterministic parity across Wave 48A-48D modules (#12814)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across all Wave 48A-48D modules', () => {
    const pureWave48SourceFiles = [
      'features/sign/filing-cover-sheet.ts',
      'components/sign/filing-cover-sheet-modal.tsx',
      'features/sign/batch-reminder-composer.ts',
      'components/sign/batch-reminder-drawer.tsx',
      'features/sign/template-quick-preview.ts',
      'components/sign/template-quick-preview-modal.tsx',
      'features/sign/signer-presign-checklist.ts',
      'components/sign/signer-presign-checklist-bar.tsx',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of pureWave48SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('produces identical deterministic outputs across all Wave 48A-48D helpers with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 48 helpers');
    });

    try {
      const coverInput = {
        envelope: {
          id: 'env-det',
          title: 'HĐ Kiểm tra',
          status: 'completed',
          sealedSha256: VALID_SHA_A,
          completedAt: '2026-12-25T04:30:00.000Z',
        },
        parties: [{ id: 'p-1', name: 'An', routingOrder: 1, taxId: '0100109107001' }],
        locale: 'vi' as const,
        origin: 'https://app.ludy.vn',
        generatedAtIso: '2026-12-25T05:00:00.000Z',
      };
      const coverModelA = buildFilingCoverSheetModel(coverInput);
      const coverModelB = buildFilingCoverSheetModel(coverInput);
      expect(coverModelA).toEqual(coverModelB);
      expect(buildFilingCoverSheetHtml(coverModelA)).toBe(buildFilingCoverSheetHtml(coverModelB));

      const batchItems = buildBatchReminderItems([makeEnvelopeSummary({ id: 'env-det-b' })], NOW_MS);
      expect(batchItems).toEqual(
        buildBatchReminderItems([makeEnvelopeSummary({ id: 'env-det-b' })], NOW_MS),
      );
      expect(
        buildBatchReminderChecklist(batchItems, { tone: 'polite', locale: 'vi', senderOrgName: 'Acme' }),
      ).toBe(
        buildBatchReminderChecklist(batchItems, { tone: 'polite', locale: 'vi', senderOrgName: 'Acme' }),
      );

      const tplInput = { summary: makeTemplateSummary(), detail: makeTemplateDetail() };
      expect(buildTemplateQuickPreview(tplInput)).toEqual(buildTemplateQuickPreview(tplInput));

      const checklistInput = {
        fields: makeCeremonyFields(),
        answers: {},
        readabilityScale: 125 as const,
      };
      expect(buildSignerPreSignChecklistState(checklistInput)).toEqual(
        buildSignerPreSignChecklistState(checklistInput),
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
