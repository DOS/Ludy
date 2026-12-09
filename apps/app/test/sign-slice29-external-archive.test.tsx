// SPDX-License-Identifier: AGPL-3.0-only
// UI component & i18n parity tests for eSign Slice 29 (#7833): Archive externally signed paper PDFs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    archiveExternalEnvelope: vi.fn(),
  },
  uploadSignPdf: vi.fn(),
}));

import { ArchiveExternalDialog } from '../src/components/sign/archive-external-dialog.tsx';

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
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const messages = locale === 'vi' ? viCatalog : en;
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={messages as never}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('eSign Slice 29 ArchiveExternalDialog and i18n parity (#7833)', () => {
  it('renders ArchiveExternalDialog with PDF upload, title, date, folder select, and notes inputs', () => {
    const html = renderWithIntl(
      <ArchiveExternalDialog
        orgSlug="acme"
        folders={[
          {
            id: '01900000-0000-7000-8000-000000000101',
            name: 'Hợp đồng thuê',
            color: 'blue',
            envelopeCount: 3,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ]}
        onClose={() => {}}
        onArchived={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-archive-external-pdf-input"');
    expect(html).toContain('data-testid="sign-archive-external-title-input"');
    expect(html).toContain('data-testid="sign-archive-external-date-input"');
    expect(html).toContain('data-testid="sign-archive-external-folder-select"');
    expect(html).toContain('data-testid="sign-archive-external-notes-input"');
    expect(html).toContain('data-testid="sign-archive-external-submit-btn"');
    expect(html).toContain('Hợp đồng thuê');
    expect(html).toContain('Lưu hợp đồng đã ký ngoài vào Kho hợp đồng');
  });

  it('keeps EN and VI i18n keys in parity with zero em/en dashes', () => {
    const viArchive = viCatalog.sign.externalArchive;
    const enArchive = en.sign.externalArchive;
    expect(Object.keys(viArchive).sort()).toEqual(Object.keys(enArchive).sort());
    expect(viCatalog.commands.sign.envelope.archive_external).toBeTruthy();
    expect(en.commands.sign.envelope.archive_external).toBeTruthy();

    for (const val of [
      ...Object.values(viArchive),
      ...Object.values(enArchive),
      viCatalog.commands.sign.envelope.archive_external,
      en.commands.sign.envelope.archive_external,
    ]) {
      expect(val).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
