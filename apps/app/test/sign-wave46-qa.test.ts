// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS & CSV-formula safety, bilingual VI/EN i18n parity,
// 375px mobile >=44px touch-target/wrapping/a11y, and 100% AI-off QA suite
// for eSign Wave 46 (Wave 47E, Slice 158, #12734).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignAuditReadinessAiResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { safeQrSvgPath } from '../src/lib/qr-svg.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';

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

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({
      children,
      closeLabel: _closeLabel,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    SheetContent: pass('div'),
    SheetHeader: pass('div'),
    SheetTitle: pass('h2'),
    SheetDescription: pass('p'),
    SheetBody: pass('div'),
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

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement } = await import('react');
  return {
    AiActionButton: ({
      children,
      className,
      disabled,
      blockedReason,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      className?: string;
      disabled?: boolean;
      blockedReason?: string | null;
      'data-testid'?: string;
    }) =>
      createElement(
        'button',
        {
          type: 'button',
          className,
          disabled: Boolean(disabled || blockedReason),
          ...(testId ? { 'data-testid': testId } : {}),
        },
        children,
      ),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

const {
  QrStandeePosterModal,
  buildQrStandeePosterHtml,
  formatStandeeFallbackLink,
  getStandeePosterInstructions,
} = await import('../src/components/sign/qr-standee-poster-modal.tsx');

const {
  ExpiryCountdownBanner,
  SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS,
  SIGN_EXPIRY_QUICK_EXTEND_DAYS,
  computeExpiryCountdownState,
} = await import('../src/components/sign/expiry-countdown-banner.tsx');

const {
  MonthlyContractRegisterDrawer,
  buildMonthlyRegisterCsv,
  buildMonthlyRegisterPrintHtml,
  buildMonthlyRegisterRows,
  classifyVerifyEnvelopeResult,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  fetchCompletedRegisterEnvelopes,
  formatVyRegisterNote,
  getCurrentVietnamPeriod,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  sanitizeMonthlyRegisterCsvCell,
  shiftVietnamPeriod,
  verifyRegisterBatch,
} = await import('../src/components/sign/monthly-contract-register.tsx');

const {
  StudioFieldChecklist,
  computeStudioFieldChecklist,
} = await import('../src/components/sign/studio-field-checklist.tsx');

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const BASE_NOW_MS = Date.parse('2026-12-25T04:00:00.000Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function isoAfter(ms: number): string {
  return new Date(BASE_NOW_MS + ms).toISOString();
}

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

function makeCompletedEnvelope(
  overrides: Partial<SignEnvelopeSummary> & { id: string; title: string },
): SignEnvelopeSummary {
  const currentPeriod = getCurrentVietnamPeriod('month');
  const monthStr = String(currentPeriod.month).padStart(2, '0');
  const defaultCompletedAt = `${currentPeriod.year}-${monthStr}-10T03:00:00.000Z`;
  return {
    status: 'completed',
    routingMode: 'sequential',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-1',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'SIGN-2026-001',
    pageCount: 3,
    expiresAt: null,
    sentAt: `${currentPeriod.year}-${monthStr}-09T02:00:00.000Z`,
    completedAt: defaultCompletedAt,
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: `${currentPeriod.year}-${monthStr}-09T01:00:00.000Z`,
    updatedAt: defaultCompletedAt,
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    recipients: [
      { displayName: 'Nguyễn Minh An', initials: 'MA', status: 'signed', signerRole: 'signer' },
      { displayName: 'Công ty TNHH Bình An', initials: 'BA', status: 'signed', signerRole: 'signer' },
    ],
    ...overrides,
  };
}

describe('Wave 47E QA (1): Printable A4/A5 Desk Standee QR Poster (46A, #12697) HTML safety & token-free fallback (#12734)', () => {
  it('formats token-free fallback links safely and generates zero-script A4/A5 print HTML without XSS or secret leaks', () => {
    for (const locale of ['vi', 'en'] as const) {
      const steps = getStandeePosterInstructions(locale);
      expect(steps).toHaveLength(3);
      for (const step of steps) {
        expect(step.trim().length).toBeGreaterThan(0);
        expect(step).not.toContain('\u2014');
      }
    }

    expect(formatStandeeFallbackLink('https://app.ludy.vn/-/sign/pub/counter-1')).toBe(
      'app.ludy.vn/-/sign/pub/counter-1',
    );
    expect(formatStandeeFallbackLink('https://app.ludy.vn/-/sign/d#secret-token-xyz')).toBe('');
    expect(formatStandeeFallbackLink('https://app.ludy.vn/-/sign/d')).toBe('');
    expect(formatStandeeFallbackLink('javascript:alert(1)')).toBe('');
    expect(formatStandeeFallbackLink('data:text/html,<script>alert(1)</script>')).toBe('');

    const qr = safeQrSvgPath('https://app.ludy.vn/-/sign/d#secret-token-xyz', 2);
    expect(qr.ok).toBe(true);
    if (!qr.ok) return;

    const a4Html = buildQrStandeePosterHtml({
      companyName: 'Bình An Co <script>alert(1)</script>',
      documentTitle: 'Phiếu đồng ý dịch vụ <img src=x onerror=alert(1)>',
      signingUrl: 'https://app.ludy.vn/-/sign/d#secret-token-xyz',
      fallbackUrl: null,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a4',
      locale: 'vi',
      accentColor: '#1d4ed8',
      deskNote: 'Quầy lễ tân <script>evil()</script>',
    });

    expect(a4Html).toContain('@page { size: A4 portrait; margin: 12mm; }');
    expect(a4Html).toContain('data-paper-size="a4"');
    expect(a4Html).not.toContain('<script>');
    expect(a4Html).not.toContain('<img src=x');
    expect(a4Html).not.toContain('secret-token-xyz');
    expect(a4Html).not.toContain('\u2014');

    const a5CspHtml = buildQrStandeePosterHtml({
      companyName: 'Binh An Co',
      documentTitle: 'Counter Waiver Form',
      signingUrl: 'https://app.ludy.vn/-/sign/pub/waiver',
      fallbackUrl: 'https://app.ludy.vn/-/sign/pub/waiver',
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize: 'a5',
      locale: 'en',
      stylesheetHrefs: ['https://app.ludy.vn/assets/index.css'],
    });

    expect(a5CspHtml).toContain('data-paper-size="a5"');
    expect(a5CspHtml).toContain('<link rel="stylesheet" href="https://app.ludy.vn/assets/index.css" />');
    expect(a5CspHtml).not.toContain('<style>');
    expect(a5CspHtml).toContain('app.ludy.vn/-/sign/pub/waiver');
    expect(a5CspHtml).not.toContain('<script');
  });
});

describe('Wave 47E QA (2): Expiry Countdown Banner & 1-Click Deadline Extension (46B, #12698) (#12734)', () => {
  it('classifies 72h warning, <24h critical, minutes, and expired deadlines deterministically', () => {
    expect(SIGN_EXPIRY_COUNTDOWN_WINDOW_HOURS).toBe(72);
    expect(SIGN_EXPIRY_QUICK_EXTEND_DAYS).toEqual([7, 14]);

    expect(
      computeExpiryCountdownState({ status: 'completed', expiresAt: isoAfter(2 * HOUR_MS), nowMs: BASE_NOW_MS }),
    ).toBeNull();
    expect(
      computeExpiryCountdownState({ status: 'draft', expiresAt: isoAfter(2 * HOUR_MS), nowMs: BASE_NOW_MS }),
    ).toBeNull();
    expect(
      computeExpiryCountdownState({ status: 'sent', expiresAt: isoAfter(73 * HOUR_MS), nowMs: BASE_NOW_MS }),
    ).toBeNull();
    expect(
      computeExpiryCountdownState({ status: 'sent', expiresAt: 'not-a-date', nowMs: BASE_NOW_MS }),
    ).toBeNull();

    const warningState = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(50 * HOUR_MS),
      nowMs: BASE_NOW_MS,
    });
    expect(warningState).toMatchObject({
      kind: 'days_hours',
      urgency: 'warning',
      days: 2,
      hours: 2,
    });

    const criticalHours = computeExpiryCountdownState({
      status: 'in_progress',
      expiresAt: isoAfter(5 * HOUR_MS + 15 * MINUTE_MS),
      nowMs: BASE_NOW_MS,
    });
    expect(criticalHours).toMatchObject({
      kind: 'hours',
      urgency: 'critical',
      hours: 5,
      minutes: 15,
    });

    const criticalMinutes = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(18 * MINUTE_MS),
      nowMs: BASE_NOW_MS,
    });
    expect(criticalMinutes).toMatchObject({
      kind: 'minutes',
      urgency: 'critical',
      minutes: 18,
    });

    const expiredByClock = computeExpiryCountdownState({
      status: 'sent',
      expiresAt: isoAfter(-MINUTE_MS),
      nowMs: BASE_NOW_MS,
    });
    expect(expiredByClock).toMatchObject({ kind: 'expired', urgency: 'expired', remainingMs: 0 });

    // Suppressed expired banner renders empty markup.
    expect(
      renderLocaleStrict(
        h(ExpiryCountdownBanner, {
          orgSlug: 'acme',
          envelopeId: 'env-exp-suppressed',
          status: 'expired',
          expiresAt: isoAfter(-HOUR_MS),
          canExtendExpiry: false,
          suppressExpired: true,
          nowMs: BASE_NOW_MS,
        }),
        'vi',
      ),
    ).toBe('');
  });
});

describe('Wave 47E QA (3): Monthly Completed Contract Register (46C, #12699) CSV formula safety, strict SHA-256 & pagination (#12734)', () => {
  it('neutralizes CSV formula injections, verifies strict sealed SHA-256 classification, and formats print HTML safely', async () => {
    const dec2026 = { mode: 'month' as const, year: 2026, month: 12, quarter: 4 as const };
    const jan2027 = shiftVietnamPeriod(dec2026, 1);
    expect(jan2027).toEqual({ mode: 'month', year: 2027, month: 1, quarter: 1 });

    const q1 = { mode: 'quarter' as const, year: 2026, month: 1, quarter: 1 as const };
    expect(shiftVietnamPeriod(q1, -1)).toEqual({ mode: 'quarter', year: 2025, month: 10, quarter: 4 });
    expect(describeMonthlyRegisterPeriod(dec2026, 'vi')).toEqual({
      key: '2026-12',
      label: 'Tháng 12/2026',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-31',
    });
    expect(describeMonthlyRegisterPeriod(q1, 'en')).toEqual({
      key: '2026-Q1',
      label: 'Q1 2026',
      dateFrom: '2026-01-01',
      dateTo: '2026-03-31',
    });

    // Strict sealed SHA-256 classification.
    expect(
      classifyVerifyEnvelopeResult(
        {
          valid: true,
          sealStatus: 'sealed',
          files: {
            pointersConsistent: true,
            sealedSha256: 'a'.repeat(64),
            sourceSha256: 'b'.repeat(64),
            certificateSha256: null,
            certificateCode: null,
          },
        },
        'standalone',
      ),
    ).toEqual({ sha256: 'a'.repeat(64), hashKind: 'sealed', verified: true, status: 'verified' });

    expect(
      classifyVerifyEnvelopeResult(
        {
          valid: true,
          sealStatus: 'pending',
          files: {
            pointersConsistent: true,
            sealedSha256: null,
            sourceSha256: 'b'.repeat(64),
            certificateSha256: null,
            certificateCode: null,
          },
        },
        'standalone',
      ),
    ).toEqual({ sha256: 'b'.repeat(64), hashKind: 'source', verified: false, status: 'unverified' });

    expect(
      classifyVerifyEnvelopeResult(
        {
          valid: true,
          sealStatus: null,
          files: {
            pointersConsistent: true,
            sealedSha256: null,
            sourceSha256: 'c'.repeat(64),
            certificateSha256: null,
            certificateCode: null,
          },
        },
        'external_archived',
      ),
    ).toEqual({ sha256: 'c'.repeat(64), hashKind: 'source', verified: true, status: 'verified' });

    // Paginated loading with deduplication and truncation flag.
    const paged = await fetchCompletedRegisterEnvelopes(
      async ({ offset }) => ({
        items: [
          makeCompletedEnvelope({ id: `env-${offset}`, title: `Contract ${offset}` }),
          makeCompletedEnvelope({ id: 'env-0', title: 'Duplicate 0' }),
        ],
        hasMore: true,
      }),
      2,
    );
    expect(paged.truncated).toBe(true);
    expect(paged.items.map((item) => item.id)).toEqual(['env-0', 'env-2']);

    // Formula-injection neutralization on all dangerous leading characters and leading whitespace.
    for (const payload of [
      '=SUM(A1:A5)',
      '+cmd|"/C calc"!A0',
      '-2+3+cmd|"/C calc"!A0',
      '@SUM(1+1)',
      '\t=HYPERLINK("http://evil.test")',
      '  =1+1',
    ]) {
      const sanitized = sanitizeMonthlyRegisterCsvCell(payload);
      expect(sanitized.startsWith(`"'`) || sanitized.startsWith(`'`), `Failed to neutralize ${payload}`).toBe(true);
    }

    const formulaEnv = makeCompletedEnvelope({
      id: 'env-formula',
      title: '=HYPERLINK("http://evil.test","Click")',
      completedAt: '2026-12-15T05:00:00.000Z',
      recipients: [
        { displayName: '+1+1=2 Party', initials: 'PP', status: 'signed', signerRole: 'signer' },
      ],
    });
    const rows = buildMonthlyRegisterRows(
      [formulaEnv],
      dec2026,
      'vi',
      {
        'env-formula': {
          sha256: 'd'.repeat(64),
          hashKind: 'sealed',
          verified: true,
          status: 'verified',
        },
      },
    );
    expect(rows).toHaveLength(1);
    expect(collectCompletedRegisterYears([formulaEnv], new Date('2026-12-25T00:00:00Z'))).toContain(2026);

    const csv = buildMonthlyRegisterCsv(rows, 'vi', { truncated: true });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain(`"'=HYPERLINK`);
    expect(csv).toContain(`,'+1+1=2 Party,`);
    expect(csv).toContain('Độ đầy đủ sổ');
    expect(monthlyRegisterCsvFilename('2026-12', '2026-12-25', true)).toBe(
      'ludy-contract-register-2026-12-partial-2026-12-25.csv',
    );
    expect(monthlyRegisterPrintFilename('2026-12', '2026-12-25', false)).toBe(
      'ludy-contract-register-2026-12-2026-12-25.html',
    );

    // Rate-limit retry in verifyRegisterBatch with injected zero-delay sleep.
    let attempts = 0;
    const batchResult = await verifyRegisterBatch(
      rows,
      {},
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw { status: 429, code: 'RATE_LIMITED', retryAfterSeconds: 1 };
        }
        return { sha256: 'e'.repeat(64), hashKind: 'sealed', verified: true, status: 'verified' };
      },
      { sleep: async () => undefined },
    );
    expect(attempts).toBe(2);
    expect(batchResult?.['env-formula']?.status).toBe('verified');

    const vySample: SignAuditReadinessAiResult = {
      ai: 'used',
      summaryText: 'Tất cả hợp đồng đều hợp lệ <script>alert(1)</script>',
      findings: [
        {
          envelopeId: 'env-formula',
          severity: 'warn',
          title: 'Cần lưu bản cứng <script>x</script>',
          recommendation: 'Lưu kèm biên bản bàn giao.',
          proposedByAi: true,
        },
      ],
      readiness: {
        items: [{ envelopeId: 'env-formula', readinessStatus: 'ready', missingItems: [] }],
        truncated: false,
      } as unknown as SignAuditReadinessAiResult['readiness'],
    };
    const vyNote = formatVyRegisterNote(vySample, 'vi', 3);
    expect(vyNote).toContain('1/3');

    const printHtml = buildMonthlyRegisterPrintHtml({
      periodRange: describeMonthlyRegisterPeriod(dec2026, 'vi'),
      rows,
      orgName: 'Bình An <script>alert(1)</script>',
      generatedAtLabel: '25/12/2026 11:00',
      locale: 'vi',
      vySummaryText: vyNote,
      truncated: true,
    });
    expect(printHtml).toContain('@page { size: A4 landscape; margin: 10mm; }');
    expect(printHtml).not.toContain('<script>');
    expect(printHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('Wave 47E QA (4): Prepare Studio Per-Signer Field Checklist (46D, #12700) unassigned guard & multi-doc jump (#12734)', () => {
  it('excludes cc, counts signature/date/text accurately, prioritizes zero-field signers, and honors activeDocFields', () => {
    const summary = computeStudioFieldChecklist({
      signers: [
        { id: 's-ready', name: 'Nguyễn Văn An', signerRole: 'signer', routingOrder: 1 },
        { id: 's-no-sig', name: 'Trần Thị Bình', signerRole: 'signer', routingOrder: 2 },
        { id: 's-zero', name: 'Lê Minh Cường', signerRole: 'signer', routingOrder: 3 },
        { id: 's-approver', name: 'Phạm Thu Hà', signerRole: 'approver', routingOrder: 4 },
        { id: 's-cc', name: 'Kế toán CC', signerRole: 'cc', routingOrder: 5 },
      ],
      fields: [
        { localId: 'f-1', signerId: 's-ready', fieldType: 'signature', pageNumber: 2, xNorm: 0.2, yNorm: 0.5, documentId: 'doc-1' },
        { localId: 'f-2', signerId: 's-ready', fieldType: 'date', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, documentId: 'doc-1' },
        { localId: 'f-3', signerId: 's-ready', fieldType: 'text', pageNumber: 3, xNorm: 0.1, yNorm: 0.2, documentId: 'doc-2' },
        { localId: 'f-4', signerId: 's-no-sig', fieldType: 'text', pageNumber: 1, xNorm: 0.3, yNorm: 0.4, documentId: 'doc-1' },
      ],
      activeDocFields: [
        { localId: 'f-3', signerId: 's-ready', fieldType: 'text', pageNumber: 3, xNorm: 0.1, yNorm: 0.2, documentId: 'doc-2' },
      ],
    });

    expect(summary.entries.map((e) => e.signerId)).toEqual(['s-ready', 's-no-sig', 's-zero', 's-approver']);
    expect(summary.signerCount).toBe(3);
    expect(summary.readySignerCount).toBe(1);
    expect(summary.zeroFieldSignerIds).toEqual(['s-zero']);
    expect(summary.missingSignatureSignerIds).toEqual(['s-no-sig', 's-zero']);
    expect(summary.firstUnassignedEntry?.signerId).toBe('s-zero');
    expect(summary.allSignersReady).toBe(false);

    const readyEntry = summary.entries[0]!;
    expect(readyEntry.signatureCount).toBe(1);
    expect(readyEntry.dateCount).toBe(1);
    expect(readyEntry.textCount).toBe(1);
    expect(readyEntry.firstFieldId).toBe('f-3');
    expect(readyEntry.firstFieldOnActiveDoc).toBe(true);

    const approverEntry = summary.entries[3]!;
    expect(approverEntry.hasZeroFields).toBe(false);
    expect(approverEntry.missingSignature).toBe(false);

    // Renders empty when only CC recipients exist.
    expect(
      renderLocaleStrict(
        h(StudioFieldChecklist, {
          signers: [{ id: 'cc-only', name: 'CC Only', signerRole: 'cc' }],
          fields: [],
          activeSignerId: null,
          onSelectSigner: vi.fn(),
        }),
        'vi',
      ),
    ).toBe('');
  });
});

describe('Wave 47E QA (5): Bilingual VI/EN i18n parity across all Wave 46A-46D namespaces (#12734)', () => {
  it('enforces 100% VI/EN leaf key parity, identical ICU placeholders, and zero em dashes across Wave 46', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    const wave46Subtrees = [
      'sign.standeePoster',
      'sign.expiryCountdown',
      'sign.monthlyRegister',
      'sign.prepareStudio.fieldChecklist',
    ] as const;

    let totalVerifiedKeys = 0;
    for (const subtreePath of wave46Subtrees) {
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

    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(100);
  });
});

describe('Wave 47E QA (6): 375px Mobile >=44px touch-target, wrapping, paired labels & XSS checks in VI and EN (#12734)', () => {
  it('verifies >=44px (min-h-11) buttons, wrap-safe classes, paired labels, zero Intl errors, and zero XSS across Wave 46A-46D', () => {
    const xssTitle = 'SuperLongUnbrokenContractTitle2026 <script>alert(1)</script>';
    const xssCompany = 'SuperLongUnbrokenCompanyName2026 <script>alert(1)</script>';
    const completedEnv = makeCompletedEnvelope({
      id: 'env-qa-46c',
      title: xssTitle,
      recipients: [
        { displayName: 'Nguyễn Minh An <script>alert(1)</script>', initials: 'MA', status: 'signed', signerRole: 'signer' },
      ],
    });

    const surfaces: readonly {
      name: string;
      element: ReactElement;
      minButtons: number;
      checkLabels: boolean;
      requiredMarkers: readonly string[];
    }[] = [
      {
        name: 'QrStandeePosterModal (both links)',
        element: h(QrStandeePosterModal, {
          open: true,
          onOpenChange: vi.fn(),
          documentTitle: xssTitle,
          companyName: xssCompany,
          accentColor: '#1d4ed8',
          directUrl: 'https://app.ludy.vn/-/sign/d#secret-token-123',
          publicHubUrl: 'https://app.ludy.vn/-/sign/pub/counter',
        }),
        minButtons: 8,
        checkLabels: true,
        requiredMarkers: [
          'qr-standee-poster-modal',
          'qr-standee-size-group',
          'qr-standee-locale-group',
          'qr-standee-source-group',
          'qr-standee-preview-svg',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'QrStandeePosterModal (direct link only, staff fallback)',
        element: h(QrStandeePosterModal, {
          open: true,
          onOpenChange: vi.fn(),
          documentTitle: xssTitle,
          companyName: 'Ludy QA',
          directUrl: 'https://app.ludy.vn/-/sign/d#secret-token-123',
        }),
        minButtons: 6,
        checkLabels: true,
        requiredMarkers: [
          'qr-standee-poster-modal',
          'qr-standee-source-badge',
          'qr-standee-preview-staff-help',
          'min-h-11',
        ],
      },
      {
        name: 'ExpiryCountdownBanner (warning + extend actions)',
        element: h(ExpiryCountdownBanner, {
          orgSlug: 'acme',
          envelopeId: 'env-qa-46b-warn',
          status: 'sent',
          expiresAt: isoAfter(36 * HOUR_MS),
          canExtendExpiry: true,
          onExtendDays: vi.fn(),
          onOpenCustomExtend: vi.fn(),
          nowMs: BASE_NOW_MS,
        }),
        minButtons: 3,
        checkLabels: false,
        requiredMarkers: [
          'expiry-countdown-banner',
          'expiry-countdown-extend-7-btn',
          'expiry-countdown-extend-14-btn',
          'expiry-countdown-custom-btn',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'ExpiryCountdownBanner (critical + read-only)',
        element: h(ExpiryCountdownBanner, {
          orgSlug: 'acme',
          envelopeId: 'env-qa-46b-ro',
          status: 'in_progress',
          expiresAt: isoAfter(4 * HOUR_MS),
          canExtendExpiry: false,
          nowMs: BASE_NOW_MS,
        }),
        minButtons: 0,
        checkLabels: false,
        requiredMarkers: [
          'expiry-countdown-banner',
          'expiry-countdown-remaining',
          'expiry-countdown-readonly-hint',
          '[overflow-wrap:anywhere]',
        ],
      },
      {
        name: 'ExpiryCountdownBanner (expired + recover)',
        element: h(ExpiryCountdownBanner, {
          orgSlug: 'acme',
          envelopeId: 'env-qa-46b-exp',
          status: 'expired',
          expiresAt: isoAfter(-2 * HOUR_MS),
          canExtendExpiry: false,
          onRecoverExpired: vi.fn(),
          nowMs: BASE_NOW_MS,
        }),
        minButtons: 1,
        checkLabels: false,
        requiredMarkers: [
          'expiry-countdown-banner',
          'expiry-countdown-expired-guidance',
          'expiry-countdown-recover-btn',
          'min-h-11',
        ],
      },
      {
        name: 'MonthlyContractRegisterDrawer (with completed rows, Vy finding & AI-off notice)',
        element: h(MonthlyContractRegisterDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          envelopes: [completedEnv],
          slug: 'acme',
          orgName: xssCompany,
          hasMore: true,
          initialHashes: {
            'env-qa-46c': {
              sha256: 'f'.repeat(64),
              hashKind: 'sealed',
              verified: true,
              status: 'verified',
            },
          },
          initialVyResult: {
            ai: 'used',
            summaryText: 'Tóm tắt kiểm toán định kỳ.',
            findings: [
              {
                envelopeId: 'env-qa-46c',
                severity: 'warn',
                title: `SuperLongUnbrokenVyFindingTitle2026 ${xssTitle}`,
                recommendation: 'Kiểm tra lưu trữ bản cứng.',
                proposedByAi: true,
              },
            ],
            readiness: {
              items: [{ envelopeId: 'env-qa-46c', readinessStatus: 'ready', missingItems: [] }],
              truncated: false,
            } as unknown as SignAuditReadinessAiResult['readiness'],
          },
        }),
        minButtons: 9,
        checkLabels: true,
        requiredMarkers: [
          'sign-monthly-register-drawer',
          'sign-monthly-register-truncated-note',
          'sign-monthly-register-presets',
          'sign-monthly-register-kpis',
          'sign-monthly-register-ai-off-notice',
          'sign-monthly-register-vy-findings',
          'sign-monthly-register-mobile-list',
          'sign-monthly-register-table',
          '[overflow-wrap:anywhere]',
          'min-h-11',
        ],
      },
      {
        name: 'MonthlyContractRegisterDrawer (empty period)',
        element: h(MonthlyContractRegisterDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          envelopes: [],
          slug: 'acme',
        }),
        minButtons: 8,
        checkLabels: true,
        requiredMarkers: [
          'sign-monthly-register-drawer',
          'sign-monthly-register-empty',
          'min-h-11',
        ],
      },
      {
        name: 'StudioFieldChecklist (unassigned guard + mixed roles)',
        element: h(StudioFieldChecklist, {
          signers: [
            { id: 's-1', name: 'Nguyễn Minh An', signerRole: 'signer', routingOrder: 1 },
            { id: 's-2', name: `Trần Thị Bình ${xssTitle}`, signerRole: 'signer', routingOrder: 2 },
            { id: 's-3', name: 'Phạm Duyệt', signerRole: 'approver', routingOrder: 3 },
          ],
          fields: [
            { localId: 'f-1', signerId: 's-1', fieldType: 'signature', pageNumber: 1 },
          ],
          activeSignerId: 's-1',
          onSelectSigner: vi.fn(),
          onQuickAddSignature: vi.fn(),
          defaultExpanded: true,
        }),
        minButtons: 6,
        checkLabels: false,
        requiredMarkers: [
          'studio-field-checklist',
          'studio-field-checklist-guard',
          'studio-field-checklist-guard-jump',
          'studio-checklist-add-sig-s-2',
          '[overflow-wrap:anywhere]',
          'flex-wrap',
          'min-h-11',
        ],
      },
      {
        name: 'StudioFieldChecklist (all ready)',
        element: h(StudioFieldChecklist, {
          signers: [{ id: 's-1', name: 'Nguyễn Minh An', signerRole: 'signer', routingOrder: 1 }],
          fields: [{ localId: 'f-1', signerId: 's-1', fieldType: 'signature', pageNumber: 1 }],
          activeSignerId: 's-1',
          onSelectSigner: vi.fn(),
          defaultExpanded: true,
        }),
        minButtons: 2,
        checkLabels: false,
        requiredMarkers: [
          'studio-field-checklist',
          'studio-checklist-ready-badge-s-1',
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

    // Targeted element-level wrapping regression checks for the 375px polish fixes.
    const standeeHtml = renderLocaleStrict(
      h(QrStandeePosterModal, {
        open: true,
        onOpenChange: vi.fn(),
        documentTitle: xssTitle,
        companyName: xssCompany,
        directUrl: 'https://app.ludy.vn/-/sign/d#secret-token-123',
      }),
      'vi',
    );
    const companyTag =
      standeeHtml.match(/<p[^>]*data-testid="qr-standee-preview-company"[^>]*>/)?.[0] ?? '';
    expect(companyTag).toContain('[overflow-wrap:anywhere]');
    const titleTag =
      standeeHtml.match(/<p[^>]*data-testid="qr-standee-preview-title"[^>]*>/)?.[0] ?? '';
    expect(titleTag).toContain('[overflow-wrap:anywhere]');

    const checklistHtml = renderLocaleStrict(
      h(StudioFieldChecklist, {
        signers: [{ id: 's-2', name: xssTitle, signerRole: 'signer', routingOrder: 1 }],
        fields: [],
        activeSignerId: null,
        onSelectSigner: vi.fn(),
        defaultExpanded: true,
      }),
      'vi',
    );
    const guardJumpTag =
      checklistHtml.match(/<button[^>]*data-testid="studio-field-checklist-guard-jump"[^>]*>/)?.[0] ?? '';
    expect(guardJumpTag).not.toBe('');
    for (const cls of ['h-auto', 'min-h-11', 'whitespace-normal', '[overflow-wrap:anywhere]']) {
      expect(guardJumpTag).toContain(cls);
    }
  });
});

describe('Wave 47E QA (7): 100% AI-off deterministic parity across Wave 46 modules (#12734)', () => {
  it('contains zero LLM, AI availability, or network fetch dependencies across pure AI-off Wave 46 modules', () => {
    const pureWave46SourceFiles = [
      'components/sign/qr-standee-poster-modal.tsx',
      'components/sign/expiry-countdown-banner.tsx',
      'components/sign/studio-field-checklist.tsx',
      'features/sign/monthly-contract-register.ts',
    ] as const;

    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];

    for (const relPath of pureWave46SourceFiles) {
      const fullPath = path.join(APP_SRC_DIR, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(
          false,
        );
      }
    }
  });

  it('keeps MonthlyContractRegisterDrawer export/print/verify controls enabled when AI is off and produces identical deterministic helper outputs without fetch', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 46 helpers');
    });

    try {
      // With AI off, MonthlyContractRegisterDrawer disables only the optional Vy button while keeping CSV/print/verify active.
      const env = makeCompletedEnvelope({ id: 'env-ai-off', title: 'Hợp đồng dịch vụ AI-off' });
      const drawerHtml = renderLocaleStrict(
        h(MonthlyContractRegisterDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          envelopes: [env],
          slug: 'acme',
        }),
        'vi',
      );
      expect(drawerHtml).toContain('sign-monthly-register-ai-off-notice');
      for (const testId of [
        'sign-monthly-register-verify-btn',
        'sign-monthly-register-export-csv-btn',
        'sign-monthly-register-print-btn',
      ]) {
        const btnTag = drawerHtml.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';
        expect(btnTag, `Missing button ${testId}`).not.toBe('');
        expect(btnTag, `Button ${testId} should remain enabled when AI is off`).not.toMatch(
          /\sdisabled(?:=""|(?=[\s>]))/,
        );
      }

      const qr = safeQrSvgPath('https://app.ludy.vn/-/sign/pub/det', 2);
      expect(qr.ok).toBe(true);
      if (qr.ok) {
        const poster1 = buildQrStandeePosterHtml({
          companyName: 'Ludy',
          documentTitle: 'Deterministic Standee',
          signingUrl: 'https://app.ludy.vn/-/sign/pub/det',
          qrSvgPath: qr.d,
          qrViewBoxSize: qr.size,
          paperSize: 'a5',
          locale: 'vi',
        });
        const poster2 = buildQrStandeePosterHtml({
          companyName: 'Ludy',
          documentTitle: 'Deterministic Standee',
          signingUrl: 'https://app.ludy.vn/-/sign/pub/det',
          qrSvgPath: qr.d,
          qrViewBoxSize: qr.size,
          paperSize: 'a5',
          locale: 'vi',
        });
        expect(poster1).toBe(poster2);
      }

      expect(
        computeExpiryCountdownState({
          status: 'sent',
          expiresAt: isoAfter(10 * HOUR_MS),
          nowMs: BASE_NOW_MS,
        }),
      ).toEqual(
        computeExpiryCountdownState({
          status: 'sent',
          expiresAt: isoAfter(10 * HOUR_MS),
          nowMs: BASE_NOW_MS,
        }),
      );

      const period = getCurrentVietnamPeriod('month');
      const rows1 = buildMonthlyRegisterRows([env], period, 'vi');
      const rows2 = buildMonthlyRegisterRows([env], period, 'vi');
      expect(rows1).toEqual(rows2);
      expect(buildMonthlyRegisterCsv(rows1, 'vi')).toBe(buildMonthlyRegisterCsv(rows2, 'vi'));

      const checklist1 = computeStudioFieldChecklist({
        signers: [{ id: 's-1', name: 'An', signerRole: 'signer' }],
        fields: [{ localId: 'f-1', signerId: 's-1', fieldType: 'signature', pageNumber: 1 }],
      });
      const checklist2 = computeStudioFieldChecklist({
        signers: [{ id: 's-1', name: 'An', signerRole: 'signer' }],
        fields: [{ localId: 'f-1', signerId: 's-1', fieldType: 'signature', pageNumber: 1 }],
      });
      expect(checklist1).toEqual(checklist2);

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
