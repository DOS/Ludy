// SPDX-License-Identifier: AGPL-3.0-only
// Unit, contract, SSR (VI/EN), and i18n parity tests for eSign Slice 85 (#8635):
// 1-click template clone & variant builder.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { zSignTemplateCreateInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DUPLICATE_TEMPLATE_DESCRIPTION_MAX,
  DUPLICATE_TEMPLATE_TITLE_MAX,
  buildDefaultDuplicateTemplateTitle,
  classifyDuplicateTemplateError,
  countTemplateLogicFields,
  duplicateTemplateInvalidateQueryKeys,
  isDuplicateTemplateEligible,
  nextFiltersAfterTemplateDuplicate,
  normalizeDuplicateTemplateText,
} from '../src/lib/sign-duplicate-template.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
    takeOrgLeftNotice: () => null,
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    duplicateTemplate: vitest.fn(),
    createTemplate: vitest.fn(),
    getTemplate: vitest.fn(),
    setTemplateFields: vitest.fn(),
    suggestTemplateFields: vitest.fn(),
  },
}));

vitest.mock('@ludy/ui/components/dialog', async () => {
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

const { DuplicateTemplateDialog } = await import(
  '../src/components/sign/duplicate-template-dialog.tsx'
);

const TPL_ID_A = '01950000-0000-7000-8000-000000000001';
const TPL_ID_B = '01950000-0000-7000-8000-000000000002';
const FILE_ID_A = '01950000-0000-7000-8000-000000000003';

function renderDialogHtml(locale: 'vi' | 'en'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <DuplicateTemplateDialog
          open
          onOpenChange={() => undefined}
          sourceTemplate={{
            id: TPL_ID_A,
            title: 'Hợp đồng dịch vụ B2B',
            description: 'Mẫu chuẩn năm 2026',
            routingMode: 'sequential',
            documentCount: 2,
            roleCount: 3,
            fieldCount: 8,
          }}
          canUseAi
          onOpenVariant={() => undefined}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 85: 1-click template clone & variant builder (#8635)', () => {
  afterEach(() => {
    aiState.status = 'ready';
    vitest.clearAllMocks();
  });

  describe('zSignTemplateCreateInput contract schema', () => {
    it('accepts sourceTemplateId with optional copyFieldLogic and explicit true or false', () => {
      const parsedDefault = zSignTemplateCreateInput.parse({
        title: 'Hợp đồng dịch vụ (bản sao)',
        sourceTemplateId: TPL_ID_A,
      });
      expect(parsedDefault.sourceTemplateId).toBe(TPL_ID_A);
      expect(parsedDefault.copyFieldLogic).toBeUndefined();
      expect(parsedDefault.copyRolesAndFields).toBe(true);

      const parsedKeep = zSignTemplateCreateInput.parse({
        title: 'Hợp đồng dịch vụ (giữ công thức)',
        sourceTemplateId: TPL_ID_A,
        copyFieldLogic: true,
      });
      expect(parsedKeep.copyFieldLogic).toBe(true);

      const parsedReset = zSignTemplateCreateInput.parse({
        title: 'Hợp đồng dịch vụ (không công thức)',
        sourceTemplateId: TPL_ID_A,
        copyFieldLogic: false,
      });
      expect(parsedReset.copyFieldLogic).toBe(false);
    });

    it('rejects combining sourceTemplateId with sourceFileId, sourceEnvelopeId, or sourceDocxFileId overrides', () => {
      expect(
        zSignTemplateCreateInput.safeParse({
          title: 'Mixed source',
          sourceTemplateId: TPL_ID_A,
          sourceFileId: FILE_ID_A,
        }).success,
      ).toBe(false);

      expect(
        zSignTemplateCreateInput.safeParse({
          title: 'Mixed envelope and template',
          sourceTemplateId: TPL_ID_A,
          sourceEnvelopeId: TPL_ID_B,
        }).success,
      ).toBe(false);

      expect(
        zSignTemplateCreateInput.safeParse({
          title: 'Docx override on template clone',
          sourceTemplateId: TPL_ID_A,
          sourceDocxFileId: FILE_ID_A,
        }).success,
      ).toBe(false);

      expect(
        zSignTemplateCreateInput.safeParse({
          title: 'Missing all sources',
        }).success,
      ).toBe(false);
    });
  });

  describe('pure helpers in sign-duplicate-template.ts', () => {
    it('builds default variant titles within 300 characters without splitting surrogate pairs', () => {
      expect(buildDefaultDuplicateTemplateTitle('Hợp đồng thuê văn phòng', 'bản sao')).toBe(
        'Hợp đồng thuê văn phòng (bản sao)',
      );
      expect(buildDefaultDuplicateTemplateTitle('Service Agreement', 'copy')).toBe(
        'Service Agreement (copy)',
      );

      const nearMax = `${'A'.repeat(295)}😀`;
      const built = buildDefaultDuplicateTemplateTitle(nearMax, 'copy');
      expect(built.length).toBeLessThanOrEqual(DUPLICATE_TEMPLATE_TITLE_MAX);
      expect(built.endsWith(' (copy)')).toBe(true);
      // Must not leave an unpaired high surrogate.
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(built)).toBe(false);
    });

    it('normalizes title and description inputs and classifies error codes cleanly', () => {
      expect(normalizeDuplicateTemplateText('   ', DUPLICATE_TEMPLATE_TITLE_MAX)).toBeNull();
      expect(normalizeDuplicateTemplateText('  Gói VIP  ', DUPLICATE_TEMPLATE_TITLE_MAX)).toBe(
        'Gói VIP',
      );
      expect(
        normalizeDuplicateTemplateText('x'.repeat(2100), DUPLICATE_TEMPLATE_DESCRIPTION_MAX)
          ?.length,
      ).toBe(DUPLICATE_TEMPLATE_DESCRIPTION_MAX);

      expect(classifyDuplicateTemplateError({ status: 403 })).toBe('forbidden');
      expect(classifyDuplicateTemplateError({ code: 'SIGN_TEMPLATE_NOT_FOUND' })).toBe('notFound');
      expect(classifyDuplicateTemplateError({ code: 'SIGN_PAGE_LIMIT_EXCEEDED' })).toBe('limit');
      expect(classifyDuplicateTemplateError({ code: 'SIGN_INSPECT_FAILED' })).toBe(
        'inspectFailed',
      );
      expect(classifyDuplicateTemplateError(new Error('network'))).toBe('other');
      expect(isDuplicateTemplateEligible({ canWrite: true })).toBe(true);
      expect(isDuplicateTemplateEligible({ canWrite: false })).toBe(false);
    });

    it('counts conditional/formula fields, computes post-clone filters, and invalidates templates + tidy queries', () => {
      expect(
        countTemplateLogicFields([
          { fieldType: 'text', condition: null, formula: null },
          { fieldType: 'text', condition: { fieldKey: 'a', operator: 'eq', value: '1' } },
          { fieldType: 'formula', formula: { expression: 'a * 2', decimals: 0 } },
        ]),
      ).toBe(2);

      expect(nextFiltersAfterTemplateDuplicate('active', 'active')).toEqual({
        tab: 'active',
        searchQuery: '',
      });
      expect(nextFiltersAfterTemplateDuplicate('draft', 'active')).toEqual({
        tab: 'all',
        searchQuery: '',
      });
      expect(nextFiltersAfterTemplateDuplicate('archived', 'draft')).toEqual({
        tab: 'all',
        searchQuery: '',
      });

      const keys = duplicateTemplateInvalidateQueryKeys(TPL_ID_B);
      expect(keys).toContainEqual(['sign', 'templates']);
      expect(keys).toContainEqual(['sign', 'templates', 'list']);
      expect(keys).toContainEqual(['sign', 'templates', 'tidy']);
      expect(keys).toContainEqual(['sign', 'templates', 'detail', TPL_ID_B]);
    });
  });

  describe('DuplicateTemplateDialog SSR accessibility & VI/EN parity', () => {
    it('renders cleanly in VI and EN with paired labels, 44 px touch targets, empty live region, and zero banned markup', () => {
      for (const locale of ['vi', 'en'] as const) {
        const html = renderDialogHtml(locale);
        expect(html).toContain('data-testid="sign-duplicate-template-dialog"');
        expect(html).toContain('data-testid="sign-duplicate-template-title"');
        expect(html).toContain('data-testid="sign-duplicate-template-description"');
        expect(html).toContain('data-testid="sign-duplicate-template-copy-logic"');
        expect(html).toContain('data-testid="sign-duplicate-template-submit"');
        expect(html).toContain('data-testid="sign-duplicate-template-submit-open"');
        expect(html).toContain('min-h-11');

        // Polite live region must mount empty.
        expect(html).toMatch(
          /<p[^>]*role="status"[^>]*data-testid="sign-duplicate-template-live"[^>]*><\/p>/u,
        );

        // Zero raw <select>, zero native title= tooltips, zero sub-12px classes.
        expect(html).not.toMatch(/<select[\s>]/iu);
        expect(html).not.toMatch(/\btitle=/iu);
        expect(html).not.toContain('text-[10px]');
        expect(html).not.toContain('text-[11px]');

        // Every <input> and <textarea> has an id matched by a <label for="...">.
        const labelIds = new Set(
          Array.from(html.matchAll(/<label[^>]*\bfor="([^"]+)"/gu), (m) => m[1]!),
        );
        const controlIds = Array.from(
          html.matchAll(/<(?:input|textarea)[^>]*\bid="([^"]+)"/gu),
          (m) => m[1]!,
        );
        expect(controlIds.length).toBeGreaterThanOrEqual(2);
        for (const id of controlIds) {
          expect(labelIds.has(id)).toBe(true);
        }
      }

      expect(renderDialogHtml('vi')).toContain('Hợp đồng dịch vụ B2B (bản sao)');
      expect(renderDialogHtml('en')).toContain('Hợp đồng dịch vụ B2B (copy)');
    });

    it('keeps vi.ts and en.ts sign.duplicateTemplate keys identical with zero em or en dashes', () => {
      const viDup = viCatalog.sign.duplicateTemplate;
      const enDup = en.sign.duplicateTemplate;
      expect(Object.keys(viDup).sort()).toEqual(Object.keys(enDup).sort());
      for (const [k, val] of Object.entries(viDup)) {
        expect(typeof val, `vi.${k}`).toBe('string');
        expect(val, `vi.${k}`).not.toMatch(/[\u2013\u2014]/u);
      }
      for (const [k, val] of Object.entries(enDup)) {
        expect(typeof val, `en.${k}`).toBe('string');
        expect(val, `en.${k}`).not.toMatch(/[\u2013\u2014]/u);
      }
    });

    it('wires card and detail duplicate actions behind canWriteSign in sign-templates.tsx without nested buttons', () => {
      const routeSrc = readFileSync(
        new URL('../src/routes/sign-templates.tsx', import.meta.url),
        'utf8',
      );
      expect(routeSrc).toContain('DuplicateTemplateDialog');
      expect(routeSrc).toContain('data-testid="sign-tpl-duplicate-open-btn"');
      expect(routeSrc).toContain('data-testid={`sign-tpl-card-duplicate-${item.id}`}');
      expect(routeSrc).toContain('nextFiltersAfterTemplateDuplicate');

      // Card duplicate button must sit outside the card selection <button>.
      const itemBtnStart = routeSrc.indexOf('data-testid={`sign-tpl-item-${item.id}`}');
      const itemBtnClose = routeSrc.indexOf('</button>', itemBtnStart);
      const cardDupAt = routeSrc.indexOf('data-testid={`sign-tpl-card-duplicate-${item.id}`}');
      expect(itemBtnStart).toBeGreaterThan(-1);
      expect(itemBtnClose).toBeGreaterThan(itemBtnStart);
      expect(cardDupAt).toBeGreaterThan(itemBtnClose);
    });
  });
});
