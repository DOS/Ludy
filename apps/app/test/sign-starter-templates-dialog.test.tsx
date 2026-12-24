// SPDX-License-Identifier: AGPL-3.0-only
// Component, accessibility, i18n, and API wrapper tests for eSign Wave 37A-1 (Slice 103, #11263):
// - SignStarterTemplatesDialog renders all 10 curated Vietnam SME starter templates, category filter,
//   paired search label, 44px mobile touch targets, and hr_contract statutory disclaimer.
// - signApi.listStarterTemplates and signApi.installVnSmeStarter delegate to the oRPC client.
// - VI/EN i18n key parity and zero em dashes in sign.vnSmeStarterLibrary.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIGN_VN_SME_STARTER_KEYS } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const clientMocks = vi.hoisted(() => ({
  listStarters: vi.fn(),
  installStarter: vi.fn(),
  prefillFromBrief: vi.fn(),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {
      sign: {
        template: {
          list_starters: clientMocks.listStarters,
          install_starter: clientMocks.installStarter,
        },
        drafter: {
          prefillFromBrief: clientMocks.prefillFromBrief,
        },
      },
    },
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { signApi } = await import('../src/lib/sign-api.ts');
const { SignStarterTemplatesDialog } = await import(
  '../src/components/sign/sign-starter-templates-dialog.tsx'
);

afterEach(() => {
  vi.clearAllMocks();
});

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(Boolean((idMatch && labelForMatches.has(idMatch[1]!)) || ariaLabelMatch), `Unlabelled control: ${tag}`).toBe(
      true,
    );
  }
}

describe('Wave 37A-1 SignStarterTemplatesDialog (#11263)', () => {
  it('renders all 10 curated Vietnam SME starter templates with category filter, 44px controls, and paired labels', () => {
    const html = renderLocale(
      <SignStarterTemplatesDialog open onOpenChange={vi.fn()} defaultOrgName="Công ty TNHH Minh Phát" />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-sme-starter-library-dialog"');
    expect(html).toContain('data-testid="sign-sme-starter-category-bar"');
    expect(html).toContain('data-testid="sign-sme-cat-internal_team"');
    expect(html).toContain('Nội bộ nhân sự');
    expect(html).toContain('Thư viện mẫu SME Việt Nam');
    expect(html).toContain('Dùng mẫu này');
    expect(html).toContain('hr_contract');
    expect(html).toContain('min-h-11');

    for (const key of SIGN_VN_SME_STARTER_KEYS) {
      expect(html).toContain(`data-testid="vn-sme-starter-card-${key}"`);
      expect(html).toContain(`data-testid="vn-sme-starter-install-${key}"`);
      expect(html).toContain(`data-testid="vn-sme-starter-vars-toggle-${key}"`);
    }

    assertPairedLabels(html);
  });

  it('delegates listStarterTemplates and installVnSmeStarter to the oRPC client', async () => {
    clientMocks.listStarters.mockResolvedValueOnce({ items: [] });
    clientMocks.installStarter.mockResolvedValueOnce({
      templateId: '01900000-0000-7000-8000-000000000301',
      starterKey: 'service_agreement',
      title: 'Hợp đồng cung cấp dịch vụ',
      sourceFileId: '01900000-0000-7000-8000-000000000302',
      version: 1,
      rolesCount: 2,
      fieldsCount: 6,
      pageCount: 1,
      variableCount: 12,
      blankVariables: [],
      blankClauses: [],
    });

    await signApi.listStarterTemplates({ category: 'commercial' });
    expect(clientMocks.listStarters).toHaveBeenCalledWith({ category: 'commercial' });

    const res = await signApi.installVnSmeStarter({
      key: 'service_agreement',
      idempotencyKey: 'idem-11263',
    });
    expect(res.starterKey).toBe('service_agreement');
    expect(clientMocks.installStarter).toHaveBeenCalledWith({
      key: 'service_agreement',
      idempotencyKey: 'idem-11263',
    });
  });

  it('maintains VI/EN i18n key parity and zero em dashes in sign.vnSmeStarterLibrary', () => {
    const viKeys = Object.keys(viCatalog.sign.vnSmeStarterLibrary).sort();
    const enKeys = Object.keys(en.sign.vnSmeStarterLibrary).sort();
    expect(viKeys).toEqual(enKeys);

    for (const val of Object.values(en.sign.vnSmeStarterLibrary)) {
      expect(val).not.toMatch(/[\u2013\u2014]/);
    }
    for (const val of Object.values(viCatalog.sign.vnSmeStarterLibrary)) {
      expect(val).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
