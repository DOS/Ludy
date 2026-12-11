// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 48 (#8021):
//   - Pure-TS ZIP STORE (method 0) magic bytes, UTF-8 flag, CRC-32 accuracy, deduplication & size cap
//   - Strict entry path sanitization (rejects traversal/leading slash, strips control/invisible chars, truncates preserving extension)
//   - Confidential/unsealed/incomplete descendant exclusion and HANDOVER_MAX_LINKED_DOCS cap
//   - README generation with Decimal settlement summary, SHA-256 checksums, and /-/verify guidance
//   - SignHandoverPackageCard SSR rendering on eligible envelopes and hidden on confidential/unsealed envelopes
//   - VI/EN i18n parity under sign.handover
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeDetail, SignEnvelopeLineageNode } from '../src/lib/sign-api.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  HANDOVER_MAX_LINKED_DOCS,
  HANDOVER_MAX_RAW_BYTES,
  buildHandoverReadmeText,
  buildSignHandoverZipPackage,
  buildZipStore,
  computeSha256Hex,
  crc32,
  filterEligibleHandoverDescendants,
  isHandoverPackageEligible,
  sanitizeZipEntryPath,
} from '../src/lib/sign-handover-zip.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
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
    queryClient: testState.qc,
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getEnvelopeLineage: vi.fn().mockResolvedValue({
      envelopeId: '01900000-0000-7000-8000-000000004801',
      ancestors: [],
      descendants: [],
    }),
    listInstallments: vi.fn().mockResolvedValue({ items: [] }),
    getEnvelope: vi.fn(),
  },
  downloadSignPdfBytes: vi.fn(),
}));

const { SignHandoverPackageCard } = await import(
  '../src/components/sign/sign-handover-package-card.tsx'
);

const SAMPLE_ENVELOPE = {
  id: '01900000-0000-7000-8000-000000004801',
  title: 'Hợp đồng triển khai phần mềm ERP 2026',
  status: 'completed',
  sealStatus: 'sealed',
  sourceKind: 'standalone',
  certificateCode: 'CS-4801-HAND-OVER',
  sealedFileId: '01900000-0000-7000-8000-000000004891',
  sealedSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  certificateFileId: '01900000-0000-7000-8000-000000004892',
  certificateSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  completedAt: '2026-12-10T09:00:00.000Z',
};

function makeLineageNode(overrides: Partial<SignEnvelopeLineageNode>): SignEnvelopeLineageNode {
  return {
    id: '01900000-0000-7000-8000-000000004810',
    title: 'Biên bản nghiệm thu đợt 1',
    status: 'completed',
    sealStatus: 'sealed',
    sourceKind: 'standalone',
    parentEnvelopeId: SAMPLE_ENVELOPE.id,
    relationshipKind: 'addendum',
    certificateCode: 'CS-4810-ACCP-0001',
    completedAt: '2026-12-11T10:00:00.000Z',
    createdAt: '2026-12-11T08:00:00.000Z',
    depth: 1,
    ...overrides,
  };
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function extractZipEntryNames(zipBytes: Uint8Array): string[] {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const names: string[] = [];
  let offset = 0;
  while (offset + 30 <= zipBytes.byteLength) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameStart = offset + 30;
    names.push(decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen)));
    offset = nameStart + nameLen + extraLen + compSize;
  }
  return names;
}

beforeEach(() => {
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vi.restoreAllMocks();
});

describe('sign-handover-zip CRC-32 & ZIP STORE builder (#8021)', () => {
  it('computes accurate IEEE CRC-32 checksums', () => {
    const encoder = new TextEncoder();
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
    expect(crc32(encoder.encode('123456789'))).toBe(0xcbf43926);
  });

  it('writes valid PK\\x03\\x04, PK\\x01\\x02, and PK\\x05\\x06 headers with UTF-8 flag and method 0 (STORE)', () => {
    const encoder = new TextEncoder();
    const payload = encoder.encode('hello-ludy-handover');
    const zip = buildZipStore([
      { path: '00_README_BAN_GIAO.txt', bytes: payload, modifiedAt: '2026-12-10T09:00:00.000Z' },
    ]);

    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    // Local file header magic: PK\x03\x04
    expect(zip[0]).toBe(0x50);
    expect(zip[1]).toBe(0x4b);
    expect(zip[2]).toBe(0x03);
    expect(zip[3]).toBe(0x04);
    expect(view.getUint16(6, true)).toBe(0x0800); // UTF-8 filename flag
    expect(view.getUint16(8, true)).toBe(0); // STORE method
    expect(view.getUint32(14, true)).toBe(crc32(payload));
    expect(view.getUint32(18, true)).toBe(payload.byteLength);
    expect(view.getUint32(22, true)).toBe(payload.byteLength);

    // Central directory header magic: PK\x01\x02
    const eocdOffset = zip.byteLength - 22;
    expect(zip[eocdOffset]).toBe(0x50);
    expect(zip[eocdOffset + 1]).toBe(0x4b);
    expect(zip[eocdOffset + 2]).toBe(0x05);
    expect(zip[eocdOffset + 3]).toBe(0x06);
    expect(view.getUint16(eocdOffset + 8, true)).toBe(1);
    expect(view.getUint16(eocdOffset + 10, true)).toBe(1);

    const cdOffset = view.getUint32(eocdOffset + 16, true);
    expect(view.getUint32(cdOffset, true)).toBe(0x02014b50);
    expect(view.getUint16(cdOffset + 8, true)).toBe(0x0800);
    expect(view.getUint16(cdOffset + 10, true)).toBe(0);
  });

  it('deduplicates colliding entry paths deterministically and case-insensitively', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const zip = buildZipStore([
      { path: '01_Hop_dong_chinh/Contract.pdf', bytes },
      { path: '01_Hop_dong_chinh/contract.pdf', bytes },
      { path: '01_Hop_dong_chinh/CONTRACT.PDF', bytes },
    ]);
    expect(extractZipEntryNames(zip)).toEqual([
      '01_Hop_dong_chinh/Contract.pdf',
      '01_Hop_dong_chinh/contract-2.pdf',
      '01_Hop_dong_chinh/CONTRACT-3.PDF',
    ]);
  });

  it('enforces the raw byte size cap (100 MiB default)', () => {
    expect(HANDOVER_MAX_RAW_BYTES).toBe(100 * 1024 * 1024);
    expect(() =>
      buildZipStore(
        [
          { path: 'a.pdf', bytes: new Uint8Array(600) },
          { path: 'b.pdf', bytes: new Uint8Array(600) },
        ],
        { maxRawBytes: 1024 },
      ),
    ).toThrow(/maximum size limit/i);
  });
});

describe('sign-handover-zip path sanitization & filtering (#8021)', () => {
  it('rejects path traversal and leading slashes, strips control/invisible chars, and preserves extension on truncation', () => {
    expect(() => sanitizeZipEntryPath('../secret.pdf')).toThrow(/traversal/i);
    expect(() => sanitizeZipEntryPath('01_Hop_dong_chinh/../../secret.pdf')).toThrow(/traversal/i);
    expect(() => sanitizeZipEntryPath('/etc/passwd')).toThrow(/relative/i);
    expect(() => sanitizeZipEntryPath('C:\\windows\\system.ini')).toThrow(/relative/i);

    const cleaned = sanitizeZipEntryPath('01_Hop_dong_chinh/\u0000\u200b\u202ehop-dong\u001f.pdf');
    expect(cleaned).toBe('01_Hop_dong_chinh/hop-dong.pdf');

    const longName = `02_Ho_so_lien_ket/${'a'.repeat(140)}.pdf`;
    const truncated = sanitizeZipEntryPath(longName);
    expect(truncated.endsWith('.pdf')).toBe(true);
    const leaf = truncated.split('/').pop() ?? '';
    expect(leaf.length).toBeLessThanOrEqual(100);
  });

  it('excludes hr_contract, meeting_minutes, unsealed, and incomplete descendants and enforces cap', () => {
    const descendants: SignEnvelopeLineageNode[] = [
      makeLineageNode({ id: '01900000-0000-7000-8000-000000000001', title: 'Valid acceptance' }),
      makeLineageNode({
        id: '01900000-0000-7000-8000-000000000002',
        title: 'Confidential HR',
        sourceKind: 'hr_contract',
      }),
      makeLineageNode({
        id: '01900000-0000-7000-8000-000000000003',
        title: 'Confidential Minutes',
        sourceKind: 'meeting_minutes',
      }),
      makeLineageNode({
        id: '01900000-0000-7000-8000-000000000004',
        title: 'Unsealed',
        sealStatus: 'pending',
      }),
      makeLineageNode({
        id: '01900000-0000-7000-8000-000000000005',
        title: 'Incomplete',
        status: 'sent',
      }),
      makeLineageNode({
        id: '01900000-0000-7000-8000-000000000006',
        title: 'Valid liquidation',
        relationshipKind: 'termination',
      }),
    ];

    const filtered = filterEligibleHandoverDescendants(descendants, HANDOVER_MAX_LINKED_DOCS);
    expect(filtered.eligible.map((n) => n.id)).toEqual([
      '01900000-0000-7000-8000-000000000001',
      '01900000-0000-7000-8000-000000000006',
    ]);
    expect(filtered.skippedCount).toBe(4);
    expect(filtered.truncatedCount).toBe(0);

    const capped = filterEligibleHandoverDescendants(descendants, 1);
    expect(capped.eligible).toHaveLength(1);
    expect(capped.truncatedCount).toBe(1);
  });

  it('checks parent envelope eligibility strictly', () => {
    expect(isHandoverPackageEligible(SAMPLE_ENVELOPE)).toBe(true);
    expect(isHandoverPackageEligible({ ...SAMPLE_ENVELOPE, sourceKind: 'hr_contract' })).toBe(false);
    expect(isHandoverPackageEligible({ ...SAMPLE_ENVELOPE, sourceKind: 'meeting_minutes' })).toBe(false);
    expect(isHandoverPackageEligible({ ...SAMPLE_ENVELOPE, sealStatus: 'pending' })).toBe(false);
    expect(isHandoverPackageEligible({ ...SAMPLE_ENVELOPE, status: 'sent' })).toBe(false);
    expect(isHandoverPackageEligible({ ...SAMPLE_ENVELOPE, sealedFileId: null })).toBe(false);
  });
});

describe('sign-handover-zip README & full package builder (#8021)', () => {
  it('computes SHA-256 hex via Web Crypto with metadata fallback', async () => {
    const hash = await computeSha256Hex(new TextEncoder().encode('abc'));
    expect(hash).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('generates README with Decimal settlement summary, SHA-256 checksums, and /-/verify guide', () => {
    const readme = buildHandoverReadmeText({
      contractTitle: SAMPLE_ENVELOPE.title,
      certificateCode: SAMPLE_ENVELOPE.certificateCode,
      completedAt: SAMPLE_ENVELOPE.completedAt,
      verifyOrigin: 'https://app.ludy.vn',
      files: [
        {
          archivePath: '01_Hop_dong_chinh/CS-4801-HAND-OVER-sealed.pdf',
          sizeBytes: 12345,
          sha256: 'deadbeef',
        },
      ],
      installments: [
        { amount: '20000000', status: 'paid' },
        { amount: '15000000', status: 'pending' },
        { amount: '5000000', status: 'waived' },
      ],
      skippedCount: 2,
    });

    expect(readme).toContain('CS-4801-HAND-OVER');
    expect(readme).toContain('35,000,000 VND');
    expect(readme).toContain('20,000,000 VND');
    expect(readme).toContain('15,000,000 VND');
    expect(readme).toContain('SHA-256: deadbeef');
    expect(readme).toContain('https://app.ludy.vn/-/verify');
    expect(readme).toContain('Da bo qua 2 tai lieu lien ket');
    expect(readme).not.toContain('\u2014');
  });

  it('builds a full handover ZIP package with parent, certificate, and eligible linked protocols', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.4 mock-sealed');
    const certBytes = new TextEncoder().encode('{"certificate":"ok"}');

    const childValid = makeLineageNode({
      id: '01900000-0000-7000-8000-000000004811',
      relationshipKind: 'addendum',
      certificateCode: 'CS-4811-ACCP',
    });
    const childConfidential = makeLineageNode({
      id: '01900000-0000-7000-8000-000000004812',
      sourceKind: 'hr_contract',
      certificateCode: 'CS-4812-HR',
    });

    const progressUpdates: { completed: number; total: number }[] = [];
    const result = await buildSignHandoverZipPackage({
      envelope: SAMPLE_ENVELOPE,
      descendants: [childValid, childConfidential],
      verifyOrigin: 'https://app.ludy.vn',
      onProgress: (p) => progressUpdates.push(p),
      fetchEnvelopeDetail: async (id) =>
        ({
          envelope: {
            id,
            title: 'Biên bản nghiệm thu đợt 1',
            status: 'completed',
            sealStatus: 'sealed',
            sourceKind: 'standalone',
            relationshipKind: 'addendum',
            certificateCode: 'CS-4811-ACCP',
            sealedFileId: '01900000-0000-7000-8000-000000004895',
            sealedSha256: 'cccccccc',
            certificateFileId: '01900000-0000-7000-8000-000000004896',
            certificateSha256: 'dddddddd',
            completedAt: '2026-12-11T10:00:00.000Z',
          },
        }) as unknown as SignEnvelopeDetail,
      fetchFileBytes: async (fileId) => (fileId.endsWith('92') || fileId.endsWith('96') ? certBytes : pdfBytes),
    });

    expect(result.bundledDocCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(result.filename).toBe('CS-4801-HAND-OVER-handover-package.zip');
    expect(progressUpdates[0]).toEqual({ completed: 0, total: 2 });
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({ completed: 2, total: 2 });

    const entryNames = extractZipEntryNames(result.zipBytes);
    expect(entryNames).toEqual([
      '00_README_BAN_GIAO.txt',
      '01_Hop_dong_chinh/CS-4801-HAND-OVER-sealed.pdf',
      '01_Hop_dong_chinh/CS-4801-HAND-OVER-certificate.json',
      '02_Ho_so_lien_ket/01_addendum_CS-4811-ACCP-sealed.pdf',
      '02_Ho_so_lien_ket/01_addendum_CS-4811-ACCP-certificate.json',
    ]);
  });
});

describe('SignHandoverPackageCard SSR rendering & i18n parity (#8021)', () => {
  it('renders handover card with previewed parent and linked sealed protocol on eligible envelope', () => {
    testState.qc.setQueryData(['sign', 'envelope', 'lineage', SAMPLE_ENVELOPE.id], {
      envelopeId: SAMPLE_ENVELOPE.id,
      ancestors: [],
      descendants: [
        makeLineageNode({
          id: '01900000-0000-7000-8000-000000004821',
          title: 'Biên bản nghiệm thu & thanh lý',
          relationshipKind: 'termination',
          certificateCode: 'CS-4821-LIQ',
        }),
        makeLineageNode({
          id: '01900000-0000-7000-8000-000000004822',
          title: 'Hợp đồng lao động bí mật',
          sourceKind: 'hr_contract',
        }),
      ],
    });

    const html = renderWithIntl(<SignHandoverPackageCard envelope={SAMPLE_ENVELOPE} />, 'vi');
    expect(html).toContain('data-testid="sign-handover-package-card"');
    expect(html).toContain('data-testid="sign-handover-zip-btn"');
    expect(html).toContain('Tải gói hồ sơ bàn giao (.zip)');
    expect(html).toContain('Hợp đồng triển khai phần mềm ERP 2026');
    expect(html).toContain('Biên bản nghiệm thu &amp; thanh lý');
    expect(html).not.toContain('Hợp đồng lao động bí mật');
    expect(html).toContain('data-testid="sign-handover-skipped-note"');
  });

  it('stays hidden on hr_contract, meeting_minutes, unsealed, incomplete, or missing sealedFileId envelopes', () => {
    expect(
      renderWithIntl(<SignHandoverPackageCard envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'hr_contract' }} />),
    ).toBe('');
    expect(
      renderWithIntl(
        <SignHandoverPackageCard envelope={{ ...SAMPLE_ENVELOPE, sourceKind: 'meeting_minutes' }} />,
      ),
    ).toBe('');
    expect(
      renderWithIntl(<SignHandoverPackageCard envelope={{ ...SAMPLE_ENVELOPE, sealStatus: 'pending' }} />),
    ).toBe('');
    expect(
      renderWithIntl(<SignHandoverPackageCard envelope={{ ...SAMPLE_ENVELOPE, status: 'sent' }} />),
    ).toBe('');
    expect(
      renderWithIntl(<SignHandoverPackageCard envelope={{ ...SAMPLE_ENVELOPE, sealedFileId: null }} />),
    ).toBe('');
  });

  it('has complete VI and EN i18n key parity under sign.handover with no em dashes', () => {
    const viKeys = Object.keys(viMessages.sign.handover).sort();
    const enKeys = Object.keys(en.sign.handover).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = (viMessages.sign.handover as Record<string, string>)[key] ?? '';
      const enVal = (en.sign.handover as Record<string, string>)[key] ?? '';
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }
  });
});
