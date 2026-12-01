// SPDX-License-Identifier: AGPL-3.0-only
// The MISA item and warehouse codes card in Settings (#1398, #2127), rendered on the server with the chart and saved
// codes seeded in the cache: region landmark and accessible title in both languages, stock-account filtering and code
// inheritance, and edit/reset controls gated by canManage.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MisaGoodsCode } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { ChartAccount } from '../src/lib/accounts.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { MisaGoodsCodesCard } = await import('../src/routes/misa-goods-codes.tsx');

const accounts: ChartAccount[] = [
  { code: '152', name: 'Nguyên liệu, vật liệu', parentCode: null, rootCode: '152', active: true, custom: false },
  { code: '152.NVL', name: 'Vật liệu chính', parentCode: '152', rootCode: '152', active: true, custom: true },
  { code: '153.OLD', name: 'Công cụ cũ', parentCode: '153', rootCode: '153', active: false, custom: true },
  { code: '156', name: 'Hàng hóa', parentCode: null, rootCode: '156', active: true, custom: false },
  { code: '156.OLD', name: 'Hàng cũ có mã', parentCode: '156', rootCode: '156', active: false, custom: true },
  { code: '6422', name: 'Chi phí QLDN', parentCode: '642', rootCode: '642', active: true, custom: false },
];

const savedCodes: MisaGoodsCode[] = [
  { accountCode: '152', itemCode: 'VT01', warehouseCode: 'KHO1', updatedAt: '2026-11-01T00:00:00.000Z' },
  { accountCode: '156.OLD', itemCode: 'HH_OLD', warehouseCode: null, updatedAt: '2026-11-01T00:00:00.000Z' },
];

function card(canManage: boolean, locale: 'en' | 'vi' = 'en'): string {
  const qc = client.current;
  qc.setQueryData(['accounts', 'list'], accounts);
  qc.setQueryData(['misaGoodsCodes', 'list'], savedCodes);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MisaGoodsCodesCard canManage={canManage} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MisaGoodsCodesCard', () => {
  beforeEach(() => client.current.clear());

  it('exposes a region landmark with the localized title in both languages (#2127)', () => {
    for (const [locale, msgs] of [
      ['en', en],
      ['vi', viMessages],
    ] as const) {
      const html = card(true, locale);
      expect(html).toContain('role="region"');
      expect(html).toContain(`aria-label="${msgs.misaGoods.title}"`);
      expect(html).toMatch(new RegExp(`<div[^>]*data-slot="card"[^>]*role="region"[^>]*aria-label="${msgs.misaGoods.title}"`));
    }
  });

  it('lists active stock accounts and inactive ones with saved codes, and restricts edit controls to managers', () => {
    const managerHtml = card(true);
    expect(managerHtml).toContain('152 · Nguyên liệu, vật liệu');
    expect(managerHtml).toContain('152.NVL · Vật liệu chính');
    expect(managerHtml).toContain('156 · Hàng hóa');
    expect(managerHtml).toContain('156.OLD · Hàng cũ có mã');
    expect(managerHtml).not.toContain('153.OLD');
    expect(managerHtml).not.toContain('6422');
    expect(managerHtml).toContain('Item VT01');
    expect(managerHtml).toContain('Warehouse KHO1');
    expect(managerHtml).toContain('From account 152');
    expect(managerHtml).toContain(`>${en.misaGoods.default}<`);
    expect(managerHtml).toContain(`>${en.misaGoods.inactive}<`);
    expect(managerHtml).toContain(`aria-label="${en.misaGoods.editOf.replace('{code}', '152')}"`);
    expect(managerHtml).toContain(`aria-label="${en.misaGoods.resetOf.replace('{code}', '152')}"`);

    const viewerHtml = card(false);
    expect(viewerHtml).toContain('role="region"');
    expect(viewerHtml).toContain(`aria-label="${en.misaGoods.title}"`);
    expect(viewerHtml).not.toContain(`>${en.misaGoods.edit}<`);
    expect(viewerHtml).not.toContain(`>${en.misaGoods.reset}<`);
  });
});
