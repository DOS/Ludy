// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR component, i18n parity, and API wrapper tests for eSign Slice 20 (#7731):
// - ClauseLibraryPanel (writer controls vs viewer read-only, category filter pills, empty seed CTA)
// - ContractDrafterDialog (Clause Library picker, seed button visibility for writers vs viewers)
// - signApi clause snippet wrappers
// - VI/EN i18n key parity and zero em dashes in English copy
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignClauseSnippetRecord } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const clientMocks = vi.hoisted(() => ({
  list: vi.fn(),
  upsert: vi.fn(),
  delete: vi.fn(),
  seed_defaults: vi.fn(),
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
    client: {
      sign: {
        clause_snippet: {
          list: clientMocks.list,
          upsert: clientMocks.upsert,
          delete: clientMocks.delete,
          seed_defaults: clientMocks.seed_defaults,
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
const { ClauseLibraryPanel } = await import('../src/components/sign/clause-library-panel.tsx');
const { ContractDrafterDialog } = await import('../src/components/sign/contract-drafter-dialog.tsx');

afterEach(() => {
  vi.clearAllMocks();
});

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_SNIPPET: SignClauseSnippetRecord = {
  id: '01900000-0000-7000-8000-000000000099',
  title: 'Thanh toán 2 đợt (50% tạm ứng / 50% nghiệm thu)',
  category: 'payment',
  body: 'Bên B thanh toán 50% khi ký và 50% khi nghiệm thu.',
  templateKinds: ['service_agreement'],
  createdBy: '01900000-0000-7000-8000-000000000001',
  updatedBy: '01900000-0000-7000-8000-000000000001',
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

describe('Slice 20 ClauseLibraryPanel SSR & role gating (#7731)', () => {
  it('renders writer controls, category filter pills, and cached snippets', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'clause-snippets', 'list', 'acme', 'all', ''], {
      items: [SAMPLE_SNIPPET],
      canManage: true,
    });
    const html = renderLocale(<ClauseLibraryPanel orgSlug="acme" canWrite={true} />, 'vi', qc);
    expect(html).toContain('data-testid="clause-library-panel"');
    expect(html).toContain('data-testid="clause-library-seed-btn"');
    expect(html).toContain('data-testid="clause-library-create-btn"');
    expect(html).toContain('data-testid="clause-library-filter-payment"');
    expect(html).toContain(`data-testid="clause-library-item-${SAMPLE_SNIPPET.id}"`);
    expect(html).toContain(`data-testid="clause-library-edit-${SAMPLE_SNIPPET.id}"`);
    expect(html).toContain(`data-testid="clause-library-delete-${SAMPLE_SNIPPET.id}"`);
  });

  it('hides create, seed, edit, and delete controls for viewer role', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'clause-snippets', 'list', 'acme', 'all', ''], {
      items: [SAMPLE_SNIPPET],
      canManage: false,
    });
    const html = renderLocale(<ClauseLibraryPanel orgSlug="acme" canWrite={false} />, 'vi', qc);
    expect(html).toContain('data-testid="clause-library-viewer-notice"');
    expect(html).toContain(`data-testid="clause-library-item-${SAMPLE_SNIPPET.id}"`);
    expect(html).not.toContain('data-testid="clause-library-seed-btn"');
    expect(html).not.toContain('data-testid="clause-library-create-btn"');
    expect(html).not.toContain(`data-testid="clause-library-edit-${SAMPLE_SNIPPET.id}"`);
    expect(html).not.toContain(`data-testid="clause-library-delete-${SAMPLE_SNIPPET.id}"`);
  });
});

describe('Slice 20 ContractDrafterDialog Clause Library picker (#7731)', () => {
  it('renders 1-click insert chips when snippets exist', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'clause-snippets', 'drafter-picker', 'acme'], {
      items: [SAMPLE_SNIPPET],
      canManage: true,
    });
    const html = renderLocale(
      <ContractDrafterDialog open={true} onOpenChange={() => {}} hasWriterRole={true} />,
      'vi',
      qc,
    );
    expect(html).toContain('data-testid="drafter-clause-library-picker"');
    expect(html).toContain(`data-testid="drafter-clause-library-insert-${SAMPLE_SNIPPET.id}"`);
  });

  it('shows seed button when library is empty for writer and hides it for viewer', () => {
    const qcWriter = new QueryClient();
    qcWriter.setQueryData(['sign', 'clause-snippets', 'drafter-picker', 'acme'], {
      items: [],
      canManage: true,
    });
    const htmlWriter = renderLocale(
      <ContractDrafterDialog open={true} onOpenChange={() => {}} hasWriterRole={true} />,
      'vi',
      qcWriter,
    );
    expect(htmlWriter).toContain('data-testid="drafter-clause-library-seed-btn"');

    const qcViewer = new QueryClient();
    qcViewer.setQueryData(['sign', 'clause-snippets', 'drafter-picker', 'acme'], {
      items: [],
      canManage: false,
    });
    const htmlViewer = renderLocale(
      <ContractDrafterDialog open={true} onOpenChange={() => {}} hasWriterRole={false} />,
      'vi',
      qcViewer,
    );
    expect(htmlViewer).not.toContain('data-testid="drafter-clause-library-seed-btn"');
  });
});

describe('Slice 20 signApi wrappers & i18n parity (#7731)', () => {
  it('forwards clause snippet API calls cleanly', async () => {
    clientMocks.list.mockResolvedValue({ items: [], canManage: true });
    clientMocks.upsert.mockResolvedValue(SAMPLE_SNIPPET);
    clientMocks.delete.mockResolvedValue({ snippetId: SAMPLE_SNIPPET.id, deleted: true });
    clientMocks.seed_defaults.mockResolvedValue({ insertedCount: 6, items: [], canManage: true });

    await signApi.listClauseSnippets({ category: 'payment' });
    expect(clientMocks.list).toHaveBeenCalledWith({ category: 'payment' });

    await signApi.upsertClauseSnippet({
      title: 'Test clause',
      category: 'custom',
      body: 'Clause body',
    });
    expect(clientMocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Test clause',
        category: 'custom',
        body: 'Clause body',
        idempotencyKey: expect.any(String),
      }),
    );

    await signApi.deleteClauseSnippet(SAMPLE_SNIPPET.id);
    expect(clientMocks.delete).toHaveBeenCalledWith(
      expect.objectContaining({ snippetId: SAMPLE_SNIPPET.id, idempotencyKey: expect.any(String) }),
    );

    await signApi.seedDefaultClauseSnippets();
    expect(clientMocks.seed_defaults).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it('maintains VI/EN key parity and zero em dashes in English copy', () => {
    const enKeys = Object.keys(en.sign.clauseLibrary).sort();
    const viKeys = Object.keys(viCatalog.sign.clauseLibrary).sort();
    expect(enKeys).toEqual(viKeys);

    const enCmdKeys = Object.keys(en.commands.sign.clause_snippet).sort();
    const viCmdKeys = Object.keys(viCatalog.commands.sign.clause_snippet).sort();
    expect(enCmdKeys).toEqual(viCmdKeys);

    const serializedEn = JSON.stringify(en.sign.clauseLibrary) + JSON.stringify(en.commands.sign.clause_snippet);
    expect(serializedEn).not.toContain('\u2014');
    expect(serializedEn).not.toContain('\u2013');
  });
});
