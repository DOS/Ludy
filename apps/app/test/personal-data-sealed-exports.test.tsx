// SPDX-License-Identifier: AGPL-3.0-only
// Tests for rendering sealedExports in the personal-data erasure result (#6048):
// verifies Vietnamese and English notices (count, formatted expiry date, read-only + auto-retention note),
// omission when sealedExports is absent, and hiding erasedNone when only sealedExports is present.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { PersonalDataErasure } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { formatDateTime } from '../src/lib/format.ts';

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

const { PersonalDataEraseResult } = await import('../src/routes/personal-data.tsx');

function renderResult(locale: 'vi' | 'en', result: PersonalDataErasure): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PersonalDataEraseResult result={result} nameOf={(id) => id} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('personal-data erasure sealedExports notice (#6048)', () => {
  it('renders Vietnamese and English notices with count, formatted expiry date, and read-only retention explanation', () => {
    const expiresAt = '2027-01-15T08:30:00.000Z';
    const expectedViExpiry = formatDateTime(expiresAt, 'vi');
    const expectedEnExpiry = formatDateTime(expiresAt, 'en');
    const viSingle = renderResult('vi', {
      erased: [{ column: 'ludy_kernel.party.email', rows: 1 }],
      kept: [],
      sealedExports: { count: 1, latestExpiresAt: expiresAt },
    });
    expect(viSingle).toContain('data-testid="personal-data-erase-result"');
    expect(viSingle).toContain('data-testid="personal-data-erase-sealed-exports"');
    expect(viSingle).toContain('role="status"');
    expect(viSingle).toContain('bg-warning/10');
    expect(viSingle).toContain('text-warning');
    expect(viSingle).toContain('1 bản xuất tổ chức đã niêm phong');
    expect(viSingle).toContain(expectedViExpiry);
    expect(viSingle).toContain('chỉ đọc');
    expect(viSingle).toContain('1 ngày sau khi hết hạn');

    const enSingle = renderResult('en', {
      erased: [{ column: 'ludy_kernel.party.email', rows: 1 }],
      kept: [],
      sealedExports: { count: 1, latestExpiresAt: expiresAt },
    });
    expect(enSingle).toContain('data-testid="personal-data-erase-sealed-exports"');
    expect(enSingle).toContain('1 unexpired sealed organization export');
    expect(enSingle).toContain('still holds');
    expect(enSingle).toContain(expectedEnExpiry);
    expect(enSingle).toContain('read-only');
    expect(enSingle).toContain('one day after expiry');

    const enPlural = renderResult('en', {
      erased: [],
      kept: [],
      sealedExports: { count: 2, latestExpiresAt: expiresAt },
    });
    expect(enPlural).toContain('2 unexpired sealed organization exports');
    expect(enPlural).toContain('still hold');
    expect(enPlural).toContain(expectedEnExpiry);
    expect(enPlural).not.toContain(en.personalData.erasedNone);

    const viOnlySealed = renderResult('vi', {
      erased: [],
      kept: [],
      sealedExports: { count: 2, latestExpiresAt: expiresAt },
    });
    expect(viOnlySealed).toContain('2 bản xuất tổ chức đã niêm phong');
    expect(viOnlySealed).not.toContain(viMessages.personalData.erasedNone);
  });

  it('omits the sealedExports alert and shows erasedNone when no data matched and sealedExports is absent', () => {
    const emptyEn = renderResult('en', { erased: [], kept: [] });
    expect(emptyEn).toContain(en.personalData.erasedNone);
    expect(emptyEn).not.toContain('data-testid="personal-data-erase-sealed-exports"');

    const emptyVi = renderResult('vi', { erased: [], kept: [] });
    expect(emptyVi).toContain(viMessages.personalData.erasedNone);
    expect(emptyVi).not.toContain('data-testid="personal-data-erase-sealed-exports"');
  });
});
