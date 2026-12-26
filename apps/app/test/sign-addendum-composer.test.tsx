// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 44D Slice 142 (#12563): 1-Click Contract Addendum Composer.
// Verifies parent contract metadata pre-fill (title, completion date, SHA-256 verification hash,
// certificate code, original signers/roles), preset clauses, PDF clause capping & tag neutralization,
// AI-off parity with optional Vy clause drafter, 44px mobile touch targets, and VI/EN i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ADDENDUM_PRESET_KINDS,
  MAX_ADDENDUM_PDF_CLAUSES,
  buildAddendumDefaultTitle,
  buildAddendumPdfClauses,
  buildAddendumPresetClauses,
  buildAddendumReferenceClause,
  formatAddendumCompletionDate,
  formatAddendumHashPreview,
  formatAddendumSignerLine,
  resolveAddendumVerificationHash,
  type AddendumSignerSummary,
} from '../src/components/sign/addendum-composer.tsx';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'demo',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement } = await import('react');
  return {
    AiActionButton: ({
      children,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      className?: string;
      'data-testid'?: string;
    }) => createElement('button', { type: 'button', className, 'data-testid': testId }, children),
  };
});

vi.mock('../src/components/ai-meter.tsx', async () => {
  const { createElement } = await import('react');
  return {
    AiMeter: ({ module }: { module?: string }) =>
      createElement('div', { 'data-testid': 'ai-meter', 'data-module': module ?? '' }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

const { AddendumComposer } = await import('../src/components/sign/addendum-composer.tsx');

const SAMPLE_SHA256 = 'a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890';
const SAMPLE_SOURCE_SHA256 = '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
const SAMPLE_SIGNERS: readonly AddendumSignerSummary[] = [
  { id: 's1', name: 'Nguyễn Văn An', email: 'an@example.com', roleLabel: 'Bên A', signerRole: 'signer' },
  { id: 's2', name: 'Trần Thị Bình', email: 'binh@example.com', roleLabel: 'Bên B', signerRole: 'signer' },
];

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Wave 44D (#12563) AddendumComposer helpers', () => {
  it('prefers sealedSha256 over sourceSha256 and formats preview cleanly', () => {
    expect(resolveAddendumVerificationHash(SAMPLE_SHA256, SAMPLE_SOURCE_SHA256)).toBe(SAMPLE_SHA256);
    expect(resolveAddendumVerificationHash('   ', SAMPLE_SOURCE_SHA256)).toBe(SAMPLE_SOURCE_SHA256);
    expect(resolveAddendumVerificationHash(null, undefined)).toBeNull();

    expect(formatAddendumHashPreview(SAMPLE_SHA256)).toBe('a1b2c3d4e5...e5f67890');
    expect(formatAddendumHashPreview('short-hash')).toBe('short-hash');
    expect(formatAddendumHashPreview('')).toBe('');
  });

  it('formats completion dates in ICT for VI and EN and handles invalid inputs', () => {
    expect(formatAddendumCompletionDate('2026-12-20T18:30:00.000Z', 'vi')).toBe('21/12/2026');
    expect(formatAddendumCompletionDate('2026-12-20T18:30:00.000Z', 'en')).toBe('2026-12-21');
    expect(formatAddendumCompletionDate('not-a-date', 'vi')).toBe('');
    expect(formatAddendumCompletionDate(null, 'en')).toBe('');
  });

  it('builds localized default titles while neutralizing template tags and em dashes', () => {
    const viTitle = buildAddendumDefaultTitle('Hợp đồng {{signature, r1}} \u2014 Dịch vụ', '01', 'vi');
    expect(viTitle).toContain('Phụ lục hợp đồng số 01');
    expect(viTitle).not.toContain('{{');
    expect(viTitle).not.toContain('}}');
    expect(viTitle).not.toContain('\u2014');

    const enTitle = buildAddendumDefaultTitle('Service Agreement', '02', 'en');
    expect(enTitle).toBe('Contract Addendum No. 02 - Service Agreement');
  });

  it('builds formal parent reference clauses citing title, completion date, certificate, SHA-256, and signers', () => {
    const refVi = buildAddendumReferenceClause({
      parentTitle: 'Hợp đồng dịch vụ kế toán 2026',
      completedAt: '2026-12-20T09:00:00.000Z',
      certificateCode: 'CERT-2026-0099',
      verificationSha256: SAMPLE_SHA256,
      signers: SAMPLE_SIGNERS,
      addendumNumber: '01',
      effectiveDate: '2026-12-24',
      locale: 'vi',
    });
    expect(refVi.heading).toContain('Căn cứ hợp đồng gốc');
    expect(refVi.body).toContain('Hợp đồng dịch vụ kế toán 2026');
    expect(refVi.body).toContain('20/12/2026');
    expect(refVi.body).toContain('CERT-2026-0099');
    expect(refVi.body).toContain(SAMPLE_SHA256);
    expect(refVi.body).toContain('Nguyễn Văn An (Bên A)');
    expect(refVi.body).toContain('Trần Thị Bình (Bên B)');

    const refEn = buildAddendumReferenceClause({
      parentTitle: 'Accounting Services Agreement 2026',
      completedAt: '2026-12-20T09:00:00.000Z',
      certificateCode: 'CERT-2026-0099',
      verificationSha256: SAMPLE_SHA256,
      signers: SAMPLE_SIGNERS,
      addendumNumber: '01',
      effectiveDate: '2026-12-24',
      locale: 'en',
    });
    expect(refEn.heading).toContain('Reference to Original Contract');
    expect(refEn.body).toContain('2026-12-20');
    expect(refEn.body).toContain(SAMPLE_SHA256);
    expect(formatAddendumSignerLine([], 'en')).toBe('Original contract signatories');
  });

  it('produces clean non-empty clauses for all 4 presets in VI and EN with decimal money formatting', () => {
    for (const locale of ['vi', 'en'] as const) {
      for (const preset of ADDENDUM_PRESET_KINDS) {
        const clauses = buildAddendumPresetClauses({
          preset,
          parentTitle: 'Hợp đồng cung cấp phần mềm',
          effectiveDate: '2026-12-24',
          newExpiryDate: '2027-12-24',
          contractValue: '15000000.50',
          currency: 'VND',
          locale,
        });
        expect(clauses.length).toBe(2);
        for (const clause of clauses) {
          expect(clause.heading.length).toBeGreaterThan(0);
          expect(clause.body.length).toBeGreaterThan(0);
          expect(clause.body).not.toContain('\u2014');
          expect(clause.body).not.toContain('\u2013');
          expect(clause.proposedByAi).toBe(false);
        }
        if (preset === 'price_adjustment') {
          expect(clauses[0]?.body).toContain('15.000.000,5 VND');
        }
      }
    }
  });

  it('prepends the reference clause, neutralizes tags, and caps PDF clauses at 8', () => {
    const referenceClause = buildAddendumReferenceClause({
      parentTitle: 'Hợp đồng gốc',
      completedAt: '2026-12-20T09:00:00.000Z',
      verificationSha256: SAMPLE_SHA256,
      signers: SAMPLE_SIGNERS,
      addendumNumber: '01',
      effectiveDate: '2026-12-24',
      locale: 'vi',
    });
    const manyUserClauses = Array.from({ length: 10 }, (_, idx) => ({
      localId: `c-${idx}`,
      heading: `Điều ${idx + 1}`,
      body: `Nội dung {{signature, r1}} điều ${idx + 1}`,
      proposedByAi: false,
    }));

    const pdfClauses = buildAddendumPdfClauses({
      referenceClause,
      userClauses: manyUserClauses,
    });
    expect(pdfClauses.length).toBe(MAX_ADDENDUM_PDF_CLAUSES);
    expect(pdfClauses[0]?.body).toContain(SAMPLE_SHA256);
    expect(pdfClauses[1]?.body).not.toContain('{{');
    expect(pdfClauses[1]?.body).not.toContain('}}');

    expect(
      buildAddendumPdfClauses({
        referenceClause,
        userClauses: [{ localId: 'empty', heading: 'Điều 1', body: '   ', proposedByAi: false }],
      }),
    ).toEqual([]);
  });
});

describe('eSign Wave 44D (#12563) AddendumComposer SSR & i18n parity', () => {
  it('renders parent reference, SHA-256 hash, original signers, Vy drafter, and 44px controls in VI and EN', () => {
    const props = {
      open: true,
      onOpenChange: () => {},
      parentEnvelopeId: '01950000-0000-7000-8000-000000012563',
      parentTitle: 'Hợp đồng cung cấp dịch vụ thiết kế',
      completedAt: '2026-12-20T09:00:00.000Z',
      certificateCode: 'CERT-2026-44D',
      sealedSha256: SAMPLE_SHA256,
      sourceSha256: SAMPLE_SOURCE_SHA256,
      parentSigners: SAMPLE_SIGNERS,
      onCreated: () => {},
    };

    const htmlVi = renderWithIntl(<AddendumComposer {...props} />, 'vi');
    expect(htmlVi).toContain('data-testid="sign-addendum-composer-dialog"');
    expect(htmlVi).toContain('Tạo phụ lục hợp đồng');
    expect(htmlVi).toContain('Hợp đồng cung cấp dịch vụ thiết kế');
    expect(htmlVi).toContain('CERT-2026-44D');
    expect(htmlVi).toContain('20/12/2026');
    expect(htmlVi).toContain('a1b2c3d4e5...e5f67890');
    expect(htmlVi).toContain('Nguyễn Văn An');
    expect(htmlVi).toContain('Trần Thị Bình');
    expect(htmlVi).toContain('data-testid="addendum-vy-draft-btn"');
    expect(htmlVi).toContain('data-testid="ai-meter"');
    expect(htmlVi).toContain('Vy soạn điều khoản');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('data-testid="addendum-submit-btn"');

    const htmlEn = renderWithIntl(<AddendumComposer {...props} />, 'en');
    expect(htmlEn).toContain('Create contract addendum');
    expect(htmlEn).toContain('2026-12-20');
    expect(htmlEn).toContain('Draft clauses with Vy');
    expect(htmlEn).toContain('Create addendum draft');
  });

  it('maintains strict VI/EN i18n key parity, zero em dashes, and no "Hỏi <name>" wording', () => {
    const viSection = viCatalog.sign.addendumComposer;
    const enSection = en.sign.addendumComposer;
    expect(Object.keys(viSection).sort()).toEqual(Object.keys(enSection).sort());
    expect(Object.keys(viSection.presets).sort()).toEqual(Object.keys(enSection.presets).sort());

    const flatten = (obj: Record<string, unknown>): string[] =>
      Object.values(obj).flatMap((v) =>
        typeof v === 'string' ? [v] : v && typeof v === 'object' ? flatten(v as Record<string, unknown>) : [],
      );

    for (const copy of [...flatten(viSection), ...flatten(enSection)]) {
      expect(copy).not.toContain('\u2014');
      expect(copy).not.toContain('\u2013');
      expect(copy).not.toMatch(/\bHỏi\s+[A-ZÀ-Ỹ]/u);
    }
  });
});
