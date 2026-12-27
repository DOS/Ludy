// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for bulk legacy paper-signed PDF archive & Vy batch extraction (Wave 5 Package P, #7854).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BULK_ARCHIVE_MAX_FILE_BYTES,
  BULK_ARCHIVE_MAX_FILES,
  applyBatchDefaultsToQueue,
  archiveSingleBulkItem,
  deriveContractTitleFromFilename,
  pollInspectReadiness,
  runBulkArchiveQueue,
  runBulkObligationExtraction,
  validateAndEnqueueBulkArchiveFiles,
  type BulkArchiveQueueItem,
} from '../src/lib/sign-bulk-archive.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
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

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: vi.fn(),
  downloadSignPdfBytes: vi.fn(),
  importSignFromGoogleDrive: vi.fn(),
  signApi: {
    archiveExternalEnvelope: vi.fn(),
    getEnvelope: vi.fn(),
    extractObligations: vi.fn(),
    suggestFolder: vi.fn(),
    setEnvelopeFolder: vi.fn(),
    createFolder: vi.fn(),
    upsertObligation: vi.fn(),
  },
}));

vi.mock('../src/lib/sign-pdf.ts', () => ({
  extractPdfPagesText: vi.fn(),
  rasterizePdfScanPages: vi.fn(),
}));

const { BulkArchiveExternalDialog } = await import('../src/components/sign/bulk-archive-external-dialog.tsx');

function makeFile(name: string, sizeBytes = 1024, type = 'application/pdf'): File {
  const file = new File(['%PDF-1.4\n'], name, { type });
  Object.defineProperty(file, 'size', { value: sizeBytes });
  return file;
}

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('sign-bulk-archive pure validation and queue helpers', () => {
  it('derives clean titles without .pdf extension', () => {
    expect(deriveContractTitleFromFilename('Hop-dong-thue-2026.pdf')).toBe('Hop-dong-thue-2026');
    expect(deriveContractTitleFromFilename('NDA_ACME.PDF')).toBe('NDA_ACME');
    expect(deriveContractTitleFromFilename('.pdf')).toBe('Untitled contract');
  });

  it('rejects non-PDF, >10MB, and >20 files while keeping valid PDFs', () => {
    const validFiles = Array.from({ length: 22 }, (_, i) => makeFile(`contract-${i + 1}.pdf`, 2048));
    const mixed: File[] = [
      makeFile('notes.docx', 1024, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      makeFile('huge.pdf', BULK_ARCHIVE_MAX_FILE_BYTES + 1, 'application/pdf'),
      ...validFiles,
    ];

    let seq = 0;
    const { nextItems, rejected } = validateAndEnqueueBulkArchiveFiles(
      [],
      mixed,
      '2026-12-10',
      () => `item-${++seq}`,
    );

    expect(nextItems).toHaveLength(BULK_ARCHIVE_MAX_FILES);
    expect(nextItems[0]?.title).toBe('contract-1');
    expect(nextItems[0]?.signedDate).toBe('2026-12-10');
    expect(rejected).toEqual([
      { fileName: 'notes.docx', reason: 'not_pdf' },
      { fileName: 'huge.pdf', reason: 'too_large' },
      { fileName: 'contract-21.pdf', reason: 'batch_limit' },
      { fileName: 'contract-22.pdf', reason: 'batch_limit' },
    ]);
  });

  it('applies shared default signedDate only to non-archived items', () => {
    const { nextItems } = validateAndEnqueueBulkArchiveFiles(
      [],
      [makeFile('a.pdf'), makeFile('b.pdf')],
      '2026-01-01',
      (() => {
        let i = 0;
        return () => `q-${++i}`;
      })(),
    );
    const withArchived: BulkArchiveQueueItem[] = [
      { ...nextItems[0]!, status: 'archived', envelopeId: 'env-1' },
      nextItems[1]!,
    ];

    const updated = applyBatchDefaultsToQueue(withArchived, '2026-06-15');
    expect(updated[0]?.signedDate).toBe('2026-01-01');
    expect(updated[1]?.signedDate).toBe('2026-06-15');
  });
});

describe('sign-bulk-archive sequential archive, partial failure, and Retry', () => {
  it('uploads and archives sequentially, preserves succeeded items on partial failure, and retries failed row', async () => {
    const { nextItems } = validateAndEnqueueBulkArchiveFiles(
      [],
      [makeFile('one.pdf'), makeFile('two.pdf'), makeFile('three.pdf')],
      '2026-05-20',
      (() => {
        let i = 0;
        return () => `row-${++i}`;
      })(),
    );

    // Edit per-file title & date before archiving
    nextItems[0]!.title = 'Hop dong 1 da sua';
    nextItems[0]!.signedDate = '2026-05-01';

    let state = [...nextItems];
    const events: string[] = [];

    const uploadPdf = vi.fn(async (file: File) => {
      events.push(`upload:${file.name}`);
      if (file.name === 'two.pdf') throw new Error('Network timeout');
      return { fileId: `file-${file.name}` };
    });

    const archiveExternal = vi.fn(async (payload: { title: string; sourceFileId: string }) => {
      events.push(`archive:${payload.sourceFileId}`);
      return {
        envelopeId: `env-${payload.sourceFileId}`,
        inspectStatus: 'pending' as const,
      };
    });

    const runResult = await runBulkArchiveQueue({
      items: state,
      defaults: { signedDate: '2026-05-20', folderId: 'folder-1', notes: 'Tu A1' },
      uploadPdf,
      archiveExternal,
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });

    expect(runResult).toEqual({ archivedCount: 2, failedCount: 1 });
    expect(events).toEqual([
      'upload:one.pdf',
      'archive:file-one.pdf',
      'upload:two.pdf',
      'upload:three.pdf',
      'archive:file-three.pdf',
    ]);
    expect(archiveExternal).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Hop dong 1 da sua',
        signedAt: '2026-05-01T00:00:00.000Z',
        folderId: 'folder-1',
        notes: 'Tu A1',
      }),
    );
    expect(state[0]?.status).toBe('archived');
    expect(state[1]?.status).toBe('error');
    expect(state[1]?.errorMessage).toBe('Network timeout');
    expect(state[2]?.status).toBe('archived');

    // Retry only failed item 2
    uploadPdf.mockResolvedValueOnce({ fileId: 'file-two.pdf' });
    const retryOutcome = await archiveSingleBulkItem({
      item: state[1]!,
      defaults: { signedDate: '2026-05-20', folderId: 'folder-1', notes: 'Tu A1' },
      uploadPdf,
      archiveExternal,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });

    expect(retryOutcome).toEqual({ ok: true, envelopeId: 'env-file-two.pdf' });
    expect(state.every((item) => item.status === 'archived')).toBe(true);
  });
});

describe('sign-bulk-archive bounded inspect poll and Vy batch extraction', () => {
  it('stops polling at maxAttempts so inspect polling is strictly bounded', async () => {
    const getEnvelope = vi.fn(async () => ({ inspectStatus: 'pending' as const }));
    const sleep = vi.fn(async () => {});

    const status = await pollInspectReadiness({
      envelopeId: 'env-1',
      initialInspectStatus: 'pending',
      getEnvelope,
      maxAttempts: 3,
      intervalMs: 100,
      timeoutMs: 5000,
      sleep,
    });

    expect(status).toBe('pending');
    expect(getEnvelope).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('runs bounded inspect poll then sequential Vy obligation extraction, and stops cleanly when AI is off', async () => {
    const baseItems: BulkArchiveQueueItem[] = [
      {
        id: '1',
        file: makeFile('lease.pdf'),
        fileName: 'lease.pdf',
        sizeBytes: 1024,
        title: 'Lease 2026',
        signedDate: '2026-01-10',
        status: 'archived',
        errorMessage: null,
        envelopeId: 'env-1',
        inspectStatus: 'pending',
        extractStatus: 'idle',
        extractCount: 0,
        extractedExpiryDate: null,
        extractNote: null,
      },
      {
        id: '2',
        file: makeFile('vendor.pdf'),
        fileName: 'vendor.pdf',
        sizeBytes: 2048,
        title: 'Vendor 2026',
        signedDate: '2026-02-10',
        status: 'archived',
        errorMessage: null,
        envelopeId: 'env-2',
        inspectStatus: 'passed',
        extractStatus: 'idle',
        extractCount: 0,
        extractedExpiryDate: null,
        extractNote: null,
      },
    ];

    let state = [...baseItems];
    const getEnvelope = vi.fn(async () => ({ inspectStatus: 'passed' as const }));
    const extractObligations = vi
      .fn()
      .mockResolvedValueOnce({
        ai: 'ok',
        status: 'proposed',
        obligation: {
          expiryDate: null,
          obligations: [],
          proposal: {
            expiryDate: '2027-01-10',
            obligations: [{ title: 'Pay rent monthly' }, { title: 'Renew 30 days prior' }],
          },
        },
      })
      .mockResolvedValueOnce({
        ai: 'off',
        status: 'off',
        obligation: null,
      });

    const summary = await runBulkObligationExtraction({
      items: state,
      getEnvelope,
      extractPdfText: async () => [{ page: 1, text: 'Lease text' }],
      extractObligations,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
      pollOptions: { maxAttempts: 2, intervalMs: 1, sleep: async () => {} },
    });

    expect(summary).toEqual({
      extractedFiles: 1,
      totalObligations: 2,
      failedFiles: 0,
      scanManualFiles: 1,
      blockedReason: 'off',
    });
    expect(getEnvelope).toHaveBeenCalledTimes(1);
    expect(state[0]?.extractStatus).toBe('extracted');
    expect(state[0]?.extractCount).toBe(2);
    expect(state[0]?.extractedExpiryDate).toBe('2027-01-10');
    expect(state[1]?.extractStatus).toBe('scan_manual');
  });
});

describe('BulkArchiveExternalDialog SSR rendering and AI-off gate', () => {
  beforeEach(() => {
    aiState.status = 'ready';
  });

  const archivedItem: BulkArchiveQueueItem = {
    id: 'row-1',
    file: makeFile('office-lease.pdf', 4096),
    fileName: 'office-lease.pdf',
    sizeBytes: 4096,
    title: 'Office Lease 2026',
    signedDate: '2026-06-15',
    status: 'archived',
    errorMessage: null,
    envelopeId: '01900000-0000-7000-8000-000000000010',
    inspectStatus: 'passed',
    extractStatus: 'idle',
    extractCount: 0,
    extractedExpiryDate: null,
    extractNote: null,
  };

  it('renders VI and EN dialogs with mobile min-h-11 targets, Vy button, and zero em dashes', () => {
    const viHtml = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        initialItems={[archivedItem]}
        onClose={() => {}}
        onOpenRenewalRadar={() => {}}
      />,
    );
    const enHtml = renderWithLocale(
      'en',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        initialItems={[archivedItem]}
        onClose={() => {}}
        onOpenRenewalRadar={() => {}}
      />,
    );

    expect(viHtml).toContain('sign-bulk-archive-dropzone');
    expect(viHtml).toContain('sign-bulk-archive-summary-banner');
    expect(viHtml).toContain('sign-bulk-archive-vy-extract-btn');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toContain('data-ai-blocked');
    expect(viHtml).not.toContain('\u2014');

    expect(enHtml).toContain('Bulk archive paper-signed contracts');
    expect(enHtml).toContain('Extract expiry &amp; obligations with Vy');
    expect(enHtml).not.toContain('\u2014');
  });

  it('gates Vy batch extraction button with data-ai-blocked="off" when AI is off while keeping archive intact', () => {
    aiState.status = 'off';
    const html = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        initialItems={[archivedItem]}
        onClose={() => {}}
        onOpenRenewalRadar={() => {}}
      />,
    );

    expect(html).toContain('sign-bulk-archive-summary-banner');
    expect(html).toContain('data-ai-blocked="off"');
  });
});
