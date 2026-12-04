// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Personal data: the invoice read counts and the stopped-scan notice (#6397, finder side of #6389). The finder returns, per column and
// handling, how many invoice reads, proposals and file names copy the value, never rows; the page shows them with their reasons, never reads a
// stopped scan as "none", and the requester's download carries the counts (and the stopped notice) only when there are some.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { PersonalDataResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: state.qc, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false };
});
vi.mock('../src/lib/auth.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), getConfig: () => ({ modules: [] }) }));

const { PersonalDataDocumentReads, PersonalDataEmptyState, PersonalDataSearchWarnings, personalDataExportBody } = await import('../src/routes/personal-data.tsx');

const READS: NonNullable<PersonalDataResult['documentReads']> = [
  { column: 'ludy_kernel.extraction.result', handling: 'keep_legal', rows: 2, reason: 'Kept with the held original (Accounting Law 88/2015)' },
  { column: 'ludy_kernel.proposal.payload', handling: 'keep_record', rows: 1, reason: 'Not posted: no retention yet (#61)' },
];

function html(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('personal-data invoice read counts (#6397)', () => {
  it('shows the total, each column with its count, handling and reason, and never a row, in Vietnamese and English', () => {
    const en = html('en', <PersonalDataDocumentReads reads={READS} />);
    expect(en).toContain('data-testid="document-reads"');
    expect(en).toContain('3 rows in invoice reads, proposals and file names copy this value');
    expect(en).toContain('ludy_kernel.extraction.result: 2 rows');
    expect(en).toContain('ludy_kernel.proposal.payload: 1 row');
    expect(en).toContain('Kept by law');
    expect(en).toContain('Kept in its record');
    expect(en).toContain('Kept with the held original (Accounting Law 88/2015)');
    expect(en).toContain('Not posted: no retention yet (#61)');
    const vietnamese = html('vi', <PersonalDataDocumentReads reads={READS} />);
    expect(vietnamese).toContain('3 dòng trong bản đọc hóa đơn, đề xuất và tên tệp có chứa giá trị này');
    expect(vietnamese).toContain('Giữ theo luật');
    expect(vietnamese).toContain('Giữ trong bản ghi');
    expect(vietnamese).toContain('Chỉ đếm, không liệt kê');
  });

  it('renders nothing when there are no counts', () => {
    expect(html('en', <PersonalDataDocumentReads reads={[]} />)).toBe('');
  });

  it('warns when the invoice scan was stopped, and the empty state then never says "none"', () => {
    const result = { meetingTextSkipped: false, truncated: false, documentReadsSkipped: true } as const;
    const both = (locale: 'vi' | 'en') =>
      html(
        locale,
        <>
          <PersonalDataSearchWarnings result={result} />
          <PersonalDataEmptyState result={result} />
        </>,
      );
    const en = both('en');
    expect(en).toContain('data-testid="personal-data-document-reads-skipped"');
    expect(en).toContain('role="status"');
    expect(en).toContain('too many invoice reads to search in one go');
    expect(en).toContain('No data matches in the records searched so far');
    const vietnamese = both('vi');
    expect(vietnamese).toContain('quá nhiều bản đọc hóa đơn');
    expect(vietnamese).toContain('Chưa tìm thấy dữ liệu nào khớp trong phần đã tìm');
    // A complete search with nothing found still says none, and shows no warning.
    const clean = html(
      'en',
      <>
        <PersonalDataSearchWarnings result={{ meetingTextSkipped: false, truncated: false }} />
        <PersonalDataEmptyState result={{ meetingTextSkipped: false }} />
      </>,
    );
    expect(clean).not.toContain('personal-data-document-reads-skipped');
    expect(clean).not.toContain('searched so far');
  });

  it('puts the counts and the stopped notice in the requester download only when present, and nothing else of the reads', () => {
    const base: PersonalDataResult = { kind: 'digits', matches: [], privateItems: null, meetingText: null, meetingTextSkipped: false, truncated: false };
    expect(personalDataExportBody('0316524870001', base)).toEqual({ value: '0316524870001', kind: 'digits', matches: [], meetingTextSkipped: false, truncated: false });
    const withReads = personalDataExportBody('0316524870001', {
      ...base,
      documentReads: [{ ...READS[0]!, internalScore: 0.5 } as unknown as NonNullable<PersonalDataResult['documentReads']>[number]],
      documentReadsSkipped: true,
    });
    expect(withReads).toEqual({
      value: '0316524870001',
      kind: 'digits',
      matches: [],
      meetingTextSkipped: false,
      documentReads: [READS[0]],
      documentReadsSkipped: true,
      truncated: false,
    });
  });
});
