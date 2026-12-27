// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Google Drive multi-file import into Bulk Archive and Vy folder suggestion (Wave 52D, #12963).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BULK_ARCHIVE_MAX_FILE_BYTES,
  BULK_ARCHIVE_MAX_FILES,
  archiveSingleBulkItem,
  runBulkArchiveQueue,
  runBulkObligationExtraction,
  validateAndEnqueueBulkArchiveFiles,
  validateAndEnqueueDriveArchiveFiles,
  type BulkArchiveQueueItem,
} from '../src/lib/sign-bulk-archive.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

const pickerConfigState = vi.hoisted(() => ({
  googlePicker: null as { apiKey: string; appId: string; clientId: string } | null,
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

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'sign'],
    googlePicker: pickerConfigState.googlePicker,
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
  },
}));

vi.mock('../src/lib/sign-pdf.ts', () => ({
  extractPdfPagesText: vi.fn(),
}));

const { BulkArchiveExternalDialog } = await import('../src/components/sign/bulk-archive-external-dialog.tsx');
const { GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES } = await import('../src/lib/google-picker.ts');

function makeLocalFile(name: string, sizeBytes = 1024): File {
  const file = new File(['%PDF-1.4\n'], name, { type: 'application/pdf' });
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

describe('sign-bulk-archive Google Drive multi-file queue validation (#12963)', () => {
  it('exports PDF and Google Docs MIME types for Bulk Archive multi-pick', () => {
    expect(GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES).toBe(
      'application/pdf,application/vnd.google-apps.document',
    );
  });

  it('enqueues 2-20 Google Drive files, deduplicates driveFileId, rejects >10MB and overflow past 20 combined files', () => {
    let seq = 0;
    const nextId = () => `id-${++seq}`;
    const { nextItems: withLocal } = validateAndEnqueueBulkArchiveFiles(
      [],
      [makeLocalFile('local-1.pdf'), makeLocalFile('local-2.pdf')],
      '2026-12-20',
      nextId,
    );

    const driveCandidates = [
      { fileId: 'drv-1', name: 'Hop-dong-thue-2026.pdf', sizeBytes: 4096 },
      { fileId: 'drv-1', name: 'Hop-dong-thue-2026.pdf', sizeBytes: 4096 },
      { fileId: 'drv-big', name: 'Huge-scan.pdf', sizeBytes: BULK_ARCHIVE_MAX_FILE_BYTES + 1 },
      ...Array.from({ length: 19 }, (_, idx) => ({
        fileId: `drv-doc-${idx + 2}`,
        name: `Google Doc ${idx + 2}`,
      })),
    ];

    const { nextItems, rejected } = validateAndEnqueueDriveArchiveFiles(
      withLocal,
      driveCandidates,
      '2026-12-20',
      nextId,
    );

    expect(nextItems).toHaveLength(BULK_ARCHIVE_MAX_FILES);
    expect(nextItems[2]?.source).toBe('drive');
    expect(nextItems[2]?.driveFileId).toBe('drv-1');
    expect(nextItems[2]?.file).toBeNull();
    expect(nextItems[2]?.title).toBe('Hop-dong-thue-2026');
    expect(nextItems[3]?.source).toBe('drive');
    expect(nextItems[3]?.sizeBytes).toBe(0);

    expect(rejected).toEqual([
      { fileName: 'Hop-dong-thue-2026.pdf', reason: 'duplicate_drive' },
      { fileName: 'Huge-scan.pdf', reason: 'too_large' },
      { fileName: 'Google Doc 19', reason: 'batch_limit' },
      { fileName: 'Google Doc 20', reason: 'batch_limit' },
    ]);
  });
});

describe('sign-bulk-archive Google Drive import progress, retry, and extraction handoff (#12963)', () => {
  it('runs sequential Drive import with importing_drive -> uploading -> archived transitions, retries failed Drive item, and caches importedFileId', async () => {
    let seq = 0;
    const { nextItems } = validateAndEnqueueDriveArchiveFiles(
      [],
      [
        { fileId: 'drv-ok', name: 'Lease-2026.pdf', sizeBytes: 2048 },
        { fileId: 'drv-fail-import', name: 'NDA-2026' },
        { fileId: 'drv-fail-archive', name: 'Service-2026.pdf', sizeBytes: 1024 },
      ],
      '2026-12-25',
      () => `row-${++seq}`,
    );

    let state = [...nextItems];
    const transitions: string[] = [];

    const importFromDrive = vi.fn(async (driveFileId: string) => {
      if (driveFileId === 'drv-fail-import') {
        throw new Error('Drive temporary failure');
      }
      return {
        fileId: `staged-${driveFileId}`,
        filename: `${driveFileId}.pdf`,
        pageCount: 3,
      };
    });

    const archiveExternal = vi.fn(async (payload: { sourceFileId: string; title: string }) => {
      if (payload.sourceFileId === 'staged-drv-fail-archive') {
        throw new Error('Archive temporary failure');
      }
      return {
        envelopeId: `env-${payload.sourceFileId}`,
        inspectStatus: 'passed' as const,
      };
    });

    const runResult = await runBulkArchiveQueue({
      items: state,
      defaults: { signedDate: '2026-12-25', folderId: 'folder-lease', notes: 'Drive batch' },
      uploadPdf: vi.fn(),
      importFromDrive,
      archiveExternal,
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
      onUpdate: (id, patch) => {
        if (patch.status) transitions.push(`${id}:${patch.status}`);
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });

    expect(runResult).toEqual({ archivedCount: 1, failedCount: 2 });
    expect(transitions).toEqual([
      'row-1:importing_drive',
      'row-1:uploading',
      'row-1:archived',
      'row-2:importing_drive',
      'row-2:error',
      'row-3:importing_drive',
      'row-3:uploading',
      'row-3:error',
    ]);
    expect(state[2]?.importedFileId).toBe('staged-drv-fail-archive');

    // Retry row-2 (Drive import failed previously -> calls importFromDrive again)
    importFromDrive.mockResolvedValueOnce({
      fileId: 'staged-drv-fail-import',
      filename: 'NDA-2026.pdf',
      pageCount: 2,
    });
    const retryRow2 = await archiveSingleBulkItem({
      item: state[1]!,
      defaults: { signedDate: '2026-12-25', folderId: 'folder-lease', notes: 'Drive batch' },
      uploadPdf: vi.fn(),
      importFromDrive,
      archiveExternal,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });
    expect(retryRow2).toEqual({ ok: true, envelopeId: 'env-staged-drv-fail-import' });

    // Retry row-3 (already imported from Drive -> skips importFromDrive and reuses importedFileId)
    const callsBeforeRow3Retry = importFromDrive.mock.calls.length;
    archiveExternal.mockResolvedValueOnce({
      envelopeId: 'env-staged-drv-fail-archive',
      inspectStatus: 'passed',
    });
    const retryRow3 = await archiveSingleBulkItem({
      item: state[2]!,
      defaults: { signedDate: '2026-12-25', folderId: 'folder-lease', notes: 'Drive batch' },
      uploadPdf: vi.fn(),
      importFromDrive,
      archiveExternal,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });
    expect(retryRow3).toEqual({ ok: true, envelopeId: 'env-staged-drv-fail-archive' });
    expect(importFromDrive).toHaveBeenCalledTimes(callsBeforeRow3Retry);
    expect(state.every((item) => item.status === 'archived')).toBe(true);
  });

  it('downloads and extracts PDF page text for Drive-imported items (file === null) before Vy obligation extraction', async () => {
    const driveArchived: BulkArchiveQueueItem[] = [
      {
        id: 'drive-1',
        source: 'drive',
        file: null,
        driveFileId: 'drv-lease-1',
        importedFileId: 'file-1',
        fileName: 'Office-Lease.pdf',
        sizeBytes: 0,
        title: 'Office Lease',
        signedDate: '2026-12-25',
        status: 'archived',
        errorMessage: null,
        envelopeId: 'env-drive-1',
        inspectStatus: 'passed',
        extractStatus: 'idle',
        extractCount: 0,
        extractedExpiryDate: null,
        extractNote: null,
      },
    ];

    let state = [...driveArchived];
    const extractPdfText = vi.fn();
    const drivePages = [{ page: 1, text: 'Office lease expires 2027-12-25' }];
    const extractDrivePdfText = vi.fn(async () => drivePages);
    const extractObligations = vi.fn(async () => ({
      ai: 'ok',
      status: 'proposed',
      obligation: {
        expiryDate: '2027-12-25',
        obligations: [{ title: 'Renew lease 30 days prior' }],
      },
    }));

    const result = await runBulkObligationExtraction({
      items: state,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText,
      extractDrivePdfText,
      extractObligations,
      formatError: (err) => String(err),
      onUpdate: (id, patch) => {
        state = state.map((item) => (item.id === id ? { ...item, ...patch } : item));
      },
    });

    expect(extractPdfText).not.toHaveBeenCalled();
    expect(extractDrivePdfText).toHaveBeenCalledWith('file-1');
    expect(extractObligations).toHaveBeenCalledWith('env-drive-1', drivePages);
    expect(result).toEqual({
      extractedFiles: 1,
      totalObligations: 1,
      failedFiles: 0,
      scanManualFiles: 0,
      blockedReason: null,
    });
    expect(state[0]?.extractStatus).toBe('extracted');
  });
});

describe('BulkArchiveExternalDialog Google Drive SSR, responsive targets, and AI-off fallback (#12963)', () => {
  const sampleFolders = [
    {
      id: 'folder-lease',
      name: 'Thuê mặt bằng',
      color: null,
      envelopeCount: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'folder-hr',
      name: 'Nhân sự',
      color: null,
      envelopeCount: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  const queuedDriveItem: BulkArchiveQueueItem = {
    id: 'drive-row-1',
    source: 'drive',
    file: null,
    driveFileId: 'drv-lease-99',
    importedFileId: null,
    fileName: 'Hop-dong-thue-mat-bang-Q1-2026-super-long-filename.pdf',
    sizeBytes: 0,
    title: 'Hợp đồng thuê mặt bằng Q1 2026',
    signedDate: '2026-12-25',
    status: 'queued',
    errorMessage: null,
    envelopeId: null,
    inspectStatus: null,
    extractStatus: 'idle',
    extractCount: 0,
    extractedExpiryDate: null,
    extractNote: null,
  };

  const archivedDriveItem: BulkArchiveQueueItem = {
    ...queuedDriveItem,
    id: 'drive-row-2',
    status: 'archived',
    importedFileId: 'staged-file-2',
    envelopeId: '01900000-0000-7000-8000-000000000099',
    inspectStatus: 'passed',
  };

  beforeEach(() => {
    aiState.status = 'ready';
    pickerConfigState.googlePicker = null;
  });

  afterEach(() => {
    pickerConfigState.googlePicker = null;
  });

  it('hides the Google Drive multi-pick button cleanly when Google Picker is not configured ($0 self-host)', () => {
    pickerConfigState.googlePicker = null;
    const html = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        folders={sampleFolders}
        initialItems={[queuedDriveItem]}
        onClose={() => {}}
      />,
    );

    expect(html).not.toContain('sign-google-drive-multi-pick-btn');
    expect(html).toContain('sign-bulk-archive-folder-select');
    expect(html).toContain('sign-bulk-archive-deterministic-folder-chip');
    expect(html).not.toContain('\u2014');
    expect(html).not.toContain('\u2013');
  });

  it('renders Google Drive multi-pick button, Drive badge, Vy folder suggest button, responsive min-h-11 and overflow-wrap in VI and EN', () => {
    pickerConfigState.googlePicker = {
      apiKey: 'AIzaSyFakeKeyForTestsOnly000000000000',
      appId: '123456789012',
      clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com',
    };

    const viHtml = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        folders={sampleFolders}
        initialItems={[queuedDriveItem, archivedDriveItem]}
        onClose={() => {}}
      />,
    );
    const enHtml = renderWithLocale(
      'en',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        folders={sampleFolders}
        initialItems={[queuedDriveItem, archivedDriveItem]}
        onClose={() => {}}
      />,
    );

    expect(viHtml).toContain('sign-google-drive-multi-pick-btn');
    expect(viHtml).toContain('Chọn từ Google Drive');
    expect(viHtml).toContain('sign-bulk-archive-drive-badge');
    expect(viHtml).toContain('sign-bulk-archive-vy-folder-btn');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).not.toContain('\u2014');
    expect(viHtml).not.toContain('\u2013');

    expect(enHtml).toContain('Pick from Google Drive');
    expect(enHtml).toContain('Suggest folder with Vy');
    expect(enHtml).not.toContain('\u2014');
    expect(enHtml).not.toContain('\u2013');
  });

  it('keeps direct folder dropdown and deterministic folder match active when AI is off while gating Vy buttons', () => {
    aiState.status = 'off';
    const html = renderWithLocale(
      'vi',
      <BulkArchiveExternalDialog
        orgSlug="acme"
        folders={sampleFolders}
        initialItems={[queuedDriveItem, archivedDriveItem]}
        onClose={() => {}}
      />,
    );

    expect(html).toContain('sign-bulk-archive-folder-select');
    expect(html).toContain('sign-bulk-archive-deterministic-folder-chip');
    expect(html).toContain('sign-bulk-archive-vy-folder-btn');
    expect(html).toContain('data-ai-blocked="off"');
  });
});
