// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR component tests for eSign Slice 63 (#8192):
// - SME fiscal folder presets, accent/case-insensitive deduplication
// - Vietnam ICT (Asia/Ho_Chi_Minh, UTC+7) fiscal quarter boundaries
// - Deterministic auto-file preview planning (quarter & origin modes)
// - Completed-tab archive filters and formula-safe UTF-8 BOM CSV export
// - PostSignArchiveOrganizerDialog & SignFoldersBar organizer trigger SSR rendering
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary, SignFolderSummary } from '../src/lib/sign-api.ts';
import {
  ARCHIVE_BULK_MAX,
  SME_DEPARTMENT_PRESETS,
  archiveLedgerCsvFilename,
  buildArchiveLedgerCsv,
  buildFiscalQuarterPresetNames,
  classifyArchiveOrigin,
  collectArchiveYears,
  filterArchiveEnvelopes,
  findMissingPresetFolderNames,
  getCurrentVietnamYear,
  getVietnamQuarterForIso,
  getVietnamTodayYmd,
  normalizeFolderName,
  planAutoFileAssignments,
  sanitizeArchiveCsvCell,
  type ArchiveFilterState,
  type ArchiveLocale,
  type ArchiveQuarter,
  type AutoFilePreviewRow,
  type VietnamQuarterInfo,
} from '../src/lib/sign-archive-organizer.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `http://localhost:3000${path}`,
  serverOrigin: () => 'http://localhost:3000',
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

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const TabsCtx = createContext<string>('');
  return {
    Tabs: ({ value = '', children }: { value?: string; children?: ReactNode }) =>
      createElement(TabsCtx.Provider, { value }, createElement('div', { 'data-slot': 'tabs' }, children)),
    TabsList: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { role: 'tablist', ...(className ? { className } : {}) }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const current = useContext(TabsCtx);
      return createElement(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': current === value,
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
    },
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => {
      const current = useContext(TabsCtx);
      return current === value ? createElement('div', { role: 'tabpanel' }, children) : null;
    },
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

const { PostSignArchiveOrganizerDialog } = await import(
  '../src/components/sign/post-sign-archive-organizer-dialog.tsx'
);
const { SignFoldersBar } = await import('../src/components/sign/sign-folders-bar.tsx');

function renderLocale(node: ReactNode, locale: ArchiveLocale = 'vi', qc = new QueryClient()): string {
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

const FOLDERS: SignFolderSummary[] = [
  {
    id: '01900000-0000-7000-8000-000000000101',
    name: '2026 - Q1',
    color: null,
    envelopeCount: 2,
    createdAt: '2026-01-05T00:00:00.000Z',
    updatedAt: '2026-01-05T00:00:00.000Z',
  },
  {
    id: '01900000-0000-7000-8000-000000000102',
    name: 'Khach hang',
    color: null,
    envelopeCount: 1,
    createdAt: '2026-01-06T00:00:00.000Z',
    updatedAt: '2026-01-06T00:00:00.000Z',
  },
];

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> & { id: string; title: string }): SignEnvelopeSummary {
  return {
    status: 'completed',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: '01900000-0000-7000-8000-000000000300',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'CERT-2026-001',
    pageCount: 3,
    expiresAt: null,
    sentAt: '2026-03-01T00:00:00.000Z',
    completedAt: '2026-03-15T04:00:00.000Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'u-owner',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-15T04:00:00.000Z',
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    folderId: null,
    folderName: null,
    starred: false,
    recipients: [],
    ...overrides,
  };
}

describe('Slice 63 sign-archive-organizer pure helpers (#8192)', () => {
  it('builds fiscal quarter presets and SME department presets for vi and en', () => {
    expect(ARCHIVE_BULK_MAX).toBe(20);
    expect(buildFiscalQuarterPresetNames(2026)).toEqual([
      '2026 - Q1',
      '2026 - Q2',
      '2026 - Q3',
      '2026 - Q4',
    ]);
    expect(SME_DEPARTMENT_PRESETS.vi).toEqual([
      'Khách hàng',
      'Nhà cung cấp',
      'Nhân sự',
      'Biên bản nghiệm thu',
    ]);
    expect(SME_DEPARTMENT_PRESETS.en).toEqual([
      'Customers',
      'Suppliers',
      'HR',
      'Acceptance Records',
    ]);
  });

  it('deduplicates preset folder names case- and accent-insensitively including Vietnamese đ/Đ', () => {
    expect(normalizeFolderName('  Khách   Hàng ')).toBe('khach hang');
    expect(normalizeFolderName('ĐỐI TÁC đồng hành')).toBe('doi tac dong hanh');

    const smePlan = findMissingPresetFolderNames(SME_DEPARTMENT_PRESETS.vi, FOLDERS);
    expect(smePlan.skipped).toEqual(['Khách hàng']);
    expect(smePlan.toCreate).toEqual(['Nhà cung cấp', 'Nhân sự', 'Biên bản nghiệm thu']);

    const quarterPlan = findMissingPresetFolderNames(buildFiscalQuarterPresetNames(2026), FOLDERS);
    expect(quarterPlan.skipped).toEqual(['2026 - Q1']);
    expect(quarterPlan.toCreate).toEqual(['2026 - Q2', '2026 - Q3', '2026 - Q4']);
  });

  it('computes Vietnam ICT (Asia/Ho_Chi_Minh, UTC+7) fiscal quarter boundaries accurately', () => {
    const q1End: VietnamQuarterInfo | null = getVietnamQuarterForIso('2026-03-31T16:59:59Z');
    expect(q1End).toEqual({ year: 2026, quarter: 1 as ArchiveQuarter, label: '2026 - Q1' });

    // 2026-03-31T18:00:00Z is 2026-04-01 01:00:00 ICT -> Q2!
    const q2Start = getVietnamQuarterForIso('2026-03-31T18:00:00Z');
    expect(q2Start).toEqual({ year: 2026, quarter: 2, label: '2026 - Q2' });

    // Year rollover in ICT: 2026-12-31T17:00:00Z -> 2027-01-01 00:00:00 ICT -> 2027 - Q1
    const nextYear = getVietnamQuarterForIso('2026-12-31T17:00:00Z');
    expect(nextYear).toEqual({ year: 2027, quarter: 1, label: '2027 - Q1' });

    expect(getVietnamQuarterForIso(null)).toBeNull();
    expect(getVietnamQuarterForIso('not-a-date')).toBeNull();

    const fixedDate = new Date('2026-12-31T18:30:00Z');
    expect(getCurrentVietnamYear(fixedDate)).toBe(2027);
    expect(getVietnamTodayYmd(fixedDate)).toBe('2027-01-01');
    expect(getVietnamTodayYmd(new Date('invalid-date'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('keeps vi and en archiveOrganizer i18n keys and placeholders in exact parity', () => {
    const viGroup = catalog('vi').sign.archiveOrganizer;
    const enGroup = catalog('en').sign.archiveOrganizer;
    const viKeys = Object.keys(viGroup).sort();
    const enKeys = Object.keys(enGroup).sort();
    expect(viKeys).toEqual(enKeys);
    const extractPlaceholders = (s: string) => Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]!).sort();
    for (const key of viKeys) {
      const k = key as keyof typeof viGroup;
      expect(extractPlaceholders(viGroup[k])).toEqual(extractPlaceholders(enGroup[k]));
    }
    expect(viGroup.autoFileSuccessToast).toContain('{moved}');
    expect(enGroup.autoFileSuccessToast).toContain('{moved}');
  });

  it('plans deterministic auto-file assignments for unfiled completed envelopes without mutating inputs', () => {
    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelope({
        id: 'env-q1',
        title: 'Hợp đồng báo giá CRM',
        sourceKind: 'crm_quote',
        completedAt: '2026-03-10T02:00:00Z',
        folderId: null,
      }),
      makeEnvelope({
        id: 'env-q2',
        title: 'Hợp đồng lao động 2026',
        sourceKind: 'hr_contract',
        completedAt: '2026-03-31T18:00:00Z',
        folderId: null,
      }),
      makeEnvelope({
        id: 'env-filed',
        title: 'Already filed contract',
        completedAt: '2026-02-01T00:00:00Z',
        folderId: FOLDERS[0]!.id,
        folderName: FOLDERS[0]!.name,
      }),
      makeEnvelope({
        id: 'env-sent',
        title: 'Still waiting signature',
        status: 'sent',
        completedAt: null,
        folderId: null,
      }),
    ];

    const quarterRows: AutoFilePreviewRow[] = planAutoFileAssignments(envelopes, FOLDERS, 'quarter', 'vi');
    expect(quarterRows).toHaveLength(2);
    expect(quarterRows[0]).toMatchObject({
      envelopeId: 'env-q1',
      targetFolderId: FOLDERS[0]!.id,
      targetFolderName: '2026 - Q1',
      needsCreation: false,
    });
    expect(quarterRows[1]).toMatchObject({
      envelopeId: 'env-q2',
      targetFolderId: null,
      targetFolderName: '2026 - Q2',
      needsCreation: true,
    });

    const originRows = planAutoFileAssignments(envelopes, FOLDERS, 'origin', 'vi');
    expect(originRows).toHaveLength(2);
    expect(originRows[0]).toMatchObject({
      envelopeId: 'env-q1',
      targetFolderId: FOLDERS[1]!.id,
      targetFolderName: 'Khach hang',
      needsCreation: false,
    });
    expect(originRows[1]).toMatchObject({
      envelopeId: 'env-q2',
      targetFolderId: null,
      targetFolderName: 'Nhân sự',
      needsCreation: true,
    });
  });

  it('filters completed archive envelopes by fiscal year, quarter, filing state, and origin', () => {
    const envelopes = [
      makeEnvelope({
        id: 'e1',
        title: 'CRM Order Q1',
        sourceKind: 'crm_order',
        completedAt: '2026-02-15T05:00:00Z',
        folderId: FOLDERS[0]!.id,
      }),
      makeEnvelope({
        id: 'e2',
        title: 'Paper Archive Q2',
        sourceKind: 'external_archived',
        completedAt: '2026-03-31T18:00:00Z',
        folderId: null,
      }),
      makeEnvelope({
        id: 'e3',
        title: 'Standalone 2025 Q4',
        sourceKind: 'standalone',
        completedAt: '2025-11-10T05:00:00Z',
        folderId: null,
      }),
    ];

    expect(classifyArchiveOrigin('crm_quote')).toBe('crm');
    expect(classifyArchiveOrigin('crm_order')).toBe('crm');
    expect(classifyArchiveOrigin('external_archived')).toBe('paper');
    expect(classifyArchiveOrigin('standalone')).toBe('standalone');

    expect(collectArchiveYears(envelopes, 2026)).toEqual([2026, 2025]);

    const filtersQ2UnfiledPaper: ArchiveFilterState = {
      year: 2026,
      quarter: 'Q2',
      filing: 'unfiled',
      origin: 'paper',
    };
    expect(filterArchiveEnvelopes(envelopes, filtersQ2UnfiledPaper).map((e) => e.id)).toEqual(['e2']);

    expect(
      filterArchiveEnvelopes(envelopes, { year: 'all', quarter: 'all', filing: 'filed', origin: 'crm' }).map(
        (e) => e.id,
      ),
    ).toEqual(['e1']);

    expect(
      filterArchiveEnvelopes(envelopes, { year: 2025, quarter: 'Q4', filing: 'all', origin: 'standalone' }).map(
        (e) => e.id,
      ),
    ).toEqual(['e3']);
  });

  it('builds UTF-8 BOM CRLF archive CSV and neutralizes formula injection on raw and leading-whitespace cells', () => {
    expect(sanitizeArchiveCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeArchiveCsvCell('  +cmd')).toBe("'  +cmd");
    expect(sanitizeArchiveCsvCell('-1')).toBe("'-1");
    expect(sanitizeArchiveCsvCell('@foo')).toBe("'@foo");
    expect(sanitizeArchiveCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeArchiveCsvCell('\n=1')).toBe(`"'\n=1"`);
    expect(sanitizeArchiveCsvCell('A, "B"')).toBe('"A, ""B"""');

    const csv = buildArchiveLedgerCsv(
      [
        makeEnvelope({
          id: 'e-inject',
          title: '=SUM(A1:A2)',
          sourceKind: 'crm_quote',
          completedAt: '2026-03-31T18:00:00Z',
          certificateCode: '  +cmd',
          folderId: FOLDERS[0]!.id,
          folderName: null,
          starred: true,
        }),
        makeEnvelope({
          id: 'e-minus',
          title: '-1',
          sourceKind: 'external_archived',
          completedAt: '2026-01-10T03:00:00Z',
          certificateCode: '@foo',
          folderId: null,
          folderName: '\t=1',
          starred: false,
        }),
      ],
      FOLDERS,
      'vi',
    );

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain("'=SUM(A1:A2),2026 - Q1,2026 - Q2,Từ CRM,2026-04-01,'  +cmd,2/2,Có");
    expect(csv).toContain("'-1,'\t=1,2026 - Q1,Hợp đồng giấy,2026-01-10,'@foo,2/2,Không");
    expect(archiveLedgerCsvFilename('2026-04-01')).toBe('ludy-sign-archive-2026-04-01.csv');
    expect(archiveLedgerCsvFilename('invalid')).toBe('ludy-sign-archive-export.csv');
  });
});

describe('Slice 63 PostSignArchiveOrganizerDialog & SignFoldersBar SSR (#8192)', () => {
  it('renders PostSignArchiveOrganizerDialog presets and auto-file preview tabs with paired labels', () => {
    const envelopes = [
      makeEnvelope({
        id: 'env-1',
        title: 'Hợp đồng dịch vụ Q2',
        completedAt: '2026-03-31T18:00:00Z',
        folderId: null,
      }),
    ];

    const presetsHtml = renderLocale(
      <PostSignArchiveOrganizerDialog
        open={true}
        onOpenChange={() => {}}
        envelopes={envelopes}
        folders={FOLDERS}
        onChanged={() => {}}
        initialTab="presets"
      />,
      'vi',
    );
    expect(presetsHtml).toContain('data-testid="sign-archive-organizer-dialog"');
    expect(presetsHtml).toContain('data-testid="sign-archive-fiscal-year-select"');
    expect(presetsHtml).toContain('data-testid="sign-archive-create-quarters-btn"');
    expect(presetsHtml).toContain('data-testid="sign-archive-create-sme-btn"');
    expect(presetsHtml).toContain('Khách hàng');
    assertPairedLabels(presetsHtml);

    const autoFileHtml = renderLocale(
      <PostSignArchiveOrganizerDialog
        open={true}
        onOpenChange={() => {}}
        envelopes={envelopes}
        folders={FOLDERS}
        onChanged={() => {}}
        initialTab="autoFile"
      />,
      'vi',
    );
    expect(autoFileHtml).toContain('data-testid="sign-archive-autofile-mode-select"');
    expect(autoFileHtml).toContain('data-testid="sign-archive-autofile-preview-table"');
    expect(autoFileHtml).toContain('data-testid="sign-archive-autofile-confirm-btn"');
    expect(autoFileHtml).toContain('Hợp đồng dịch vụ Q2');
    expect(autoFileHtml).toContain('2026 - Q2');
    assertPairedLabels(autoFileHtml);
  });

  it('renders archive organizer trigger button in SignFoldersBar only for writers when callback is provided', () => {
    const writerHtml = renderLocale(
      <SignFoldersBar
        folders={FOLDERS}
        activeFolderId={null}
        canWrite={true}
        onSelectFolder={() => {}}
        onFoldersChanged={() => {}}
        onOpenArchiveOrganizer={() => {}}
      />,
      'vi',
    );
    expect(writerHtml).toContain('data-testid="sign-open-archive-organizer-btn"');
    expect(writerHtml).toContain('Tổ chức lưu trữ');

    const viewerHtml = renderLocale(
      <SignFoldersBar
        folders={FOLDERS}
        activeFolderId={null}
        canWrite={false}
        onSelectFolder={() => {}}
        onFoldersChanged={() => {}}
        onOpenArchiveOrganizer={() => {}}
      />,
      'vi',
    );
    expect(viewerHtml).not.toContain('data-testid="sign-open-archive-organizer-btn"');
  });
});
