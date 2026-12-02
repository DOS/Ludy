// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for InboxFileChip (#2188, #5364) and summarizeActionStrip, rendered on the server across English and Vietnamese catalogs.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileStatus } from '@ludy/kernel-contract';
import type { Locale } from '../src/i18n/locale.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => ({}),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      [key: string]: unknown;
    }) => {
      const href = to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [key, value] of Object.entries(rest)) {
        if (key === 'className' || key === 'aria-current' || key.startsWith('data-')) {
          domProps[key] = value;
        }
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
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
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance', 'social'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true, modules: ['kernel', 'finance', 'social'], stream: false }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: undefined, entities: [] }),
  useLegalEntity: () => ({ entities: [], entityId: null, settled: true }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: () => undefined,
}));

const { InboxFileChip, summarizeActionStrip } = await import('../src/components/inbox-action-strip.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { catalog, setActiveLocale, translatorFor } = await import('../src/i18n/runtime.ts');
const { formatDateTime } = await import('../src/lib/format.ts');

type Statement = NonNullable<FileStatus['statement']>;

function makeStatement(over: Partial<Statement> = {}): Statement {
  return {
    state: 'staged',
    bankAccount: '1121.VCB',
    accountMask: '*******1234',
    filename: 'sao-ke-thang-10.xlsx',
    lines: 5,
    newLines: 5,
    duplicateLines: 0,
    conflictLines: 0,
    feed: null,
    skippedRows: [],
    skippedRowCount: 0,
    from: '2026-10-01',
    to: '2026-10-31',
    totalIn: '1000000',
    totalOut: '0',
    decidedBy: null,
    origin: { channel: 'upload', by: 'An', from: null },
    entity: { id: '0190a000-0000-7000-8000-0000000000e1', name: 'Cty Demo' },
    ...over,
  };
}

function makeFile(over: Partial<FileStatus> = {}): FileStatus {
  return {
    id: '0190a000-0000-7000-8000-0000000000f1',
    filename: 'sao-ke-thang-10.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    status: 'staged',
    error: null,
    statement: makeStatement(),
    proposalId: null,
    proposalStatus: null,
    voided: false,
    version: 1,
    canReextract: false,
    createdAt: '2026-10-20T01:00:00.000Z',
    ...over,
  };
}

function renderChip(node: ReactNode, locale: Locale = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.qc.clear();
});

describe('InboxFileChip', () => {
  it('renders statement-skipped-badge with localized skippedBadge text in en and vi when skippedRowCount > 0', () => {
    const file = makeFile({
      statement: makeStatement({ skippedRowCount: 3 }),
    });

    for (const locale of ['en', 'vi'] as const) {
      const html = renderChip(<InboxFileChip file={file} />, locale);
      const expectedBadgeText = translatorFor(locale)('inbox.staged.skippedBadge', { count: 3 });
      expect(html).toContain('data-testid="statement-skipped-badge"');
      expect(html).toContain(expectedBadgeText);
    }

    const singleFile = makeFile({
      statement: makeStatement({ skippedRowCount: 1 }),
    });
    const singleEn = renderChip(<InboxFileChip file={singleFile} />, 'en');
    expect(singleEn).toContain(translatorFor('en')('inbox.staged.skippedBadge', { count: 1 }));
  });

  it('omits statement-skipped-badge when skippedRowCount is 0 or statement is null', () => {
    const zeroSkipped = makeFile({
      statement: makeStatement({ skippedRowCount: 0 }),
    });
    const noStatement = makeFile({
      status: 'proposed',
      proposalId: '0190a000-0000-7000-8000-0000000000p1',
      proposalStatus: 'pending',
      statement: null,
    });

    for (const locale of ['en', 'vi'] as const) {
      expect(renderChip(<InboxFileChip file={zeroSkipped} />, locale)).not.toContain('data-testid="statement-skipped-badge"');
      expect(renderChip(<InboxFileChip file={noStatement} />, locale)).not.toContain('data-testid="statement-skipped-badge"');
    }
  });

  it('renders statement-decided-by with member name or localized formerMember text in en and vi', () => {
    const decidedAt = '2026-10-21T08:30:00.000Z';
    const withName = makeFile({
      status: 'imported',
      statement: makeStatement({
        state: 'imported',
        decidedBy: { name: 'Minh Anh', at: decidedAt },
      }),
    });
    const formerMember = makeFile({
      status: 'dismissed',
      statement: makeStatement({
        state: 'rejected',
        decidedBy: { name: null, at: decidedAt },
      }),
    });
    const undecided = makeFile({
      statement: makeStatement({ decidedBy: null }),
    });

    for (const locale of ['en', 'vi'] as const) {
      const t = translatorFor(locale);
      const when = formatDateTime(decidedAt, locale);

      const withNameHtml = renderChip(<InboxFileChip file={withName} />, locale);
      expect(withNameHtml).toContain('data-testid="statement-decided-by"');
      expect(withNameHtml).toContain('Minh Anh');
      expect(withNameHtml).toContain(t('inbox.staged.decidedBy', { state: 'imported', name: 'Minh Anh', when }));

      const formerHtml = renderChip(<InboxFileChip file={formerMember} />, locale);
      const formerLabel = catalog(locale).inbox.staged.formerMember;
      expect(formerHtml).toContain('data-testid="statement-decided-by"');
      expect(formerHtml).toContain(formerLabel);
      expect(formerHtml).toContain(t('inbox.staged.decidedBy', { state: 'rejected', name: formerLabel, when }));

      expect(renderChip(<InboxFileChip file={undecided} />, locale)).not.toContain('data-testid="statement-decided-by"');
    }
  });

  it('renders the re-read button only when onReextract is provided, canReextract is true, and file is failed or voided', () => {
    const onReextract = vi.fn();

    const failedReextractable = makeFile({
      status: 'failed',
      error: 'Parse error',
      statement: null,
      canReextract: true,
    });
    const voidedReextractable = makeFile({
      status: 'proposed',
      proposalId: '0190a000-0000-7000-8000-0000000000p2',
      proposalStatus: 'executed',
      voided: true,
      statement: null,
      canReextract: true,
    });
    const failedNotReextractable = makeFile({
      status: 'failed',
      error: 'Parse error',
      statement: null,
      canReextract: false,
    });
    const proposedActive = makeFile({
      status: 'proposed',
      proposalId: '0190a000-0000-7000-8000-0000000000p3',
      proposalStatus: 'executed',
      voided: false,
      statement: null,
      canReextract: true,
    });

    for (const locale of ['en', 'vi'] as const) {
      const rereadLabel = catalog(locale).inbox.reread;

      const failedHtml = renderChip(<InboxFileChip file={failedReextractable} onReextract={onReextract} />, locale);
      expect(failedHtml).toContain(`<button`);
      expect(failedHtml).toContain(rereadLabel);

      const voidedHtml = renderChip(<InboxFileChip file={voidedReextractable} onReextract={onReextract} reextractPending={true} />, locale);
      expect(voidedHtml).toContain(rereadLabel);
      expect(voidedHtml).toContain('aria-busy="true"');

      expect(renderChip(<InboxFileChip file={failedNotReextractable} onReextract={onReextract} />, locale)).not.toContain(rereadLabel);
      expect(renderChip(<InboxFileChip file={proposedActive} onReextract={onReextract} />, locale)).not.toContain(rereadLabel);
      expect(renderChip(<InboxFileChip file={failedReextractable} />, locale)).not.toContain(rereadLabel);
    }
  });
});

describe('summarizeActionStrip', () => {
  it('returns zero counts across all categories when inputs are zero', () => {
    expect(
      summarizeActionStrip({
        failedFilesCount: 0,
        failedJobsTotal: 0,
        stagedMarketplaceCount: 0,
        stagedColumnsCount: 0,
        stagedIncomeCount: 0,
        stagedStatementsCount: 0,
        openBankLinesCount: 0,
        originalsTotal: 0,
        socialAttentionTotal: 0,
        socialMailsCount: 0,
        hiddenAppsCount: 0,
      }),
    ).toEqual({
      failedCount: 0,
      stagedCount: 0,
      bankCount: 0,
      originalsCount: 0,
      socialCount: 0,
      hiddenCount: 0,
      totalCount: 0,
    });
  });

  it('aggregates failed, staged, bank, originals, social, hidden, and total counts accurately', () => {
    expect(
      summarizeActionStrip({
        failedFilesCount: 2,
        failedJobsTotal: 3,
        stagedMarketplaceCount: 1,
        stagedColumnsCount: 2,
        stagedIncomeCount: 3,
        stagedStatementsCount: 4,
        openBankLinesCount: 5,
        originalsTotal: 6,
        socialAttentionTotal: 7,
        socialMailsCount: 8,
        hiddenAppsCount: 9,
      }),
    ).toEqual({
      failedCount: 5,
      stagedCount: 10,
      bankCount: 5,
      originalsCount: 6,
      socialCount: 15,
      hiddenCount: 9,
      totalCount: 50,
    });
  });
});
