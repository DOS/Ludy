// SPDX-License-Identifier: AGPL-3.0-only
// The print view of one posted cash voucher (#6814), rendered on the server from a seeded cache: Ludy's own layout (no form number), the business and its tax code, the number and date, who paid or was paid, the reason, the amount in
// figures and in words, the lines of the entry, the signature lines in one list, a watermark on a reversed voucher, and a message instead of a paper for what has none. The screen's own controls are print:hidden.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatDate, formatMoney } from '../src/lib/format.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai', id: '00000000-0000-4000-8000-0000000000a1' }),
    Link: ({ children, to, params, className, ...rest }: { children?: unknown; to: string; params?: Record<string, string>; className?: string; [k: string]: unknown }) =>
      createElement('a', { href: to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? ''), className, ...rest }, children as never),
  };
});
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return { queryKey, queryFn: () => Promise.reject(new Error('not fetched')) };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.qc, errorMessage: (e: unknown) => String(e) };
});

const { VoucherPrintPage } = await import('../src/routes/voucher-print.tsx');

const ID = '00000000-0000-4000-8000-0000000000a1';
const ENTRY = '00000000-0000-4000-8000-0000000000b1';
const ENTITY = '00000000-0000-4000-8000-0000000000c1';
const voucher = (over: Record<string, unknown> = {}) => ({
  id: ID,
  type: 'cash_receipt',
  number: 1,
  code: 'PT00001',
  date: '2026-09-30',
  cashAccount: '1111',
  party: { id: '00000000-0000-4000-8000-0000000000d1', name: 'Công ty TNHH Khách Mẫu', taxCode: '0312345678' },
  personName: 'Nguyễn Văn An',
  description: 'Khách trả nợ tiền hàng tháng 9',
  amount: '1500000',
  journalEntryId: ENTRY,
  reversal: null,
  proposalId: null,
  legalEntityId: ENTITY,
  ...over,
});
const entry = {
  id: ENTRY,
  lines: [
    { lineNo: 1, accountCode: '1111', accountName: 'Tiền mặt', debit: '1500000', credit: '0' },
    { lineNo: 2, accountCode: '131', accountName: 'Phải thu khách hàng', debit: '0', credit: '1500000' },
  ],
};
const entities = [{ id: ENTITY, name: 'Cửa hàng Hoa Mai', kind: 'company', taxCode: '0109999999', parentId: null, isDefault: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }];

function render(seed: { voucher: unknown; entry?: unknown }, locale: 'vi' | 'en' = 'vi'): string {
  state.qc.clear();
  state.qc.setQueryData(['org', 'get'], { slug: 'hoa-mai', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' });
  state.qc.setQueryData(['vouchers', 'get', { id: ID }], seed.voucher);
  if (seed.entry !== undefined) state.qc.setQueryData(['journal', 'get', { id: ENTRY }], seed.entry);
  state.qc.setQueryData(['legalEntities', 'list'], entities);
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <VoucherPrintPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

afterEach(() => setActiveLocale('vi'));

describe('the print view of a phiếu thu', () => {
  it('lists the business, the number and date, the payer, the reason, the amount in figures and in words, and the lines of the entry', () => {
    const html = render({ voucher: voucher(), entry });
    for (const text of ['Cửa hàng Hoa Mai', '0109999999', 'PT00001', 'Nguyễn Văn An', 'Công ty TNHH Khách Mẫu', '0312345678', 'Khách trả nợ tiền hàng tháng 9', '1111']) expect(html, text).toContain(text);
    expect(html).toContain(formatDate('2026-09-30', 'vi'));
    expect(html).toContain(formatMoney('1500000', 'vi'));
    expect(html).toContain('Một triệu năm trăm nghìn đồng chẵn');
    // The title names the paper; the people line names who paid in, since this is a receipt.
    expect(html).toContain('Phiếu thu');
    expect(html).toContain('Người nộp tiền:');
    expect(html).not.toContain('Người nhận tiền:');
    expect(html).toContain('Lý do thu:');
    // The lines of the entry that posted it.
    expect(html).toContain('1111 · Tiền mặt');
    expect(html).toContain('131 · Phải thu khách hàng');
  });

  it('prints the signature lines of the receipt in order, each with its own titles, and no other', () => {
    const html = render({ voucher: voucher(), entry });
    const block = /data-testid="voucher-print-signatures"[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
    const titles = ['Giám đốc', 'Kế toán trưởng', 'Người lập phiếu', 'Người nộp tiền', 'Thủ quỹ'];
    const at = titles.map((t) => block.indexOf(t));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    for (const t of titles) expect(block, t).toContain(t);
    expect(block).not.toContain('Người nhận tiền');
    expect(block.match(/\(Ký, họ tên\)/g)).toHaveLength(5);
  });

  it('has no watermark when the voucher is not reversed, and claims no form number', () => {
    const html = render({ voucher: voucher(), entry });
    expect(html).toContain('data-reversed="false"');
    expect(html).not.toContain('voucher-watermark');
    expect(html).not.toMatch(/Mẫu số|01-TT|02-TT|Thông tư/);
  });

  it('keeps the controls of the screen out of the paper: the way back and the Print button are print:hidden', () => {
    const html = render({ voucher: voucher(), entry });
    const controls = /<div class="[^"]*print:hidden[^"]*">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    expect(controls).toContain('In phiếu');
    expect(controls).toContain('Về danh sách chứng từ');
    // The paper itself drops its border and padding when printed, and the print button text is not inside it.
    const paper = /<article[\s\S]*<\/article>/.exec(html)?.[0] ?? '';
    expect(paper).toContain('print:border-0');
    expect(paper).not.toContain('In phiếu');
  });
});

describe('the print view of a phiếu chi', () => {
  it('names the payee, the reason of the payment and the payee\'s signature, and reads an amount with units and "linh" in words', () => {
    const html = render({ voucher: voucher({ type: 'cash_payment', code: 'PC00007', amount: '2000105', personName: null, party: null }), entry });
    expect(html).toContain('Phiếu chi');
    expect(html).toContain('PC00007');
    expect(html).toContain('Người nhận tiền:');
    expect(html).toContain('Lý do chi:');
    expect(html).not.toContain('Người nộp tiền');
    expect(html).toContain('Hai triệu một trăm linh năm đồng chẵn');
    const block = /data-testid="voucher-print-signatures"[\s\S]*?<\/ul>/.exec(html)?.[0] ?? '';
    expect(block).toContain('Người nhận tiền');
    expect(block).not.toContain('Người nộp tiền');
  });
});

describe('a reversed voucher', () => {
  it('has a diagonal watermark and a line saying when its entry was reversed, and still lists everything', () => {
    const html = render({ voucher: voucher({ reversal: { id: '00000000-0000-4000-8000-0000000000e1', entryDate: '2026-10-05' } }), entry });
    expect(html).toContain('data-reversed="true"');
    expect(html).toMatch(/data-testid="voucher-watermark"[^>]*>ĐÃ ĐẢO</);
    expect(html).toContain('-rotate-[30deg]');
    expect(html).toContain(`Chứng từ này đã được đảo bút toán ngày ${formatDate('2026-10-05', 'vi')}`);
    expect(html).toContain('PT00001');
    expect(html).toContain('Một triệu năm trăm nghìn đồng chẵn');
  });
});

describe('a voucher with no paper', () => {
  it('says so when there is no such voucher', () => {
    const html = render({ voucher: null });
    expect(html).toContain('data-testid="voucher-print-unavailable"');
    expect(html).toContain('Không tìm thấy chứng từ này.');
    expect(html).not.toContain('data-testid="voucher-print"');
  });

  it('says so for a bank credit or debit note, which is the bank\'s document', () => {
    for (const type of ['bank_credit', 'bank_debit']) {
      const html = render({ voucher: voucher({ type }), entry });
      expect(html, type).toContain('Chỉ phiếu thu và phiếu chi có bản in');
      expect(html, type).not.toContain('data-testid="voucher-print"');
    }
  });

  it('says so for a voucher that no entry posted', () => {
    const html = render({ voucher: voucher({ journalEntryId: null }) });
    expect(html).toContain('Chứng từ này chưa được ghi sổ nên chưa in được.');
    expect(html).not.toContain('data-testid="voucher-print"');
  });
});

describe('the paper in English', () => {
  it('has English labels and signature titles, and the amount in words stays Vietnamese, as the paper is a Vietnamese document', () => {
    const html = render({ voucher: voucher(), entry }, 'en');
    expect(html).toContain('Cash receipt');
    expect(html).toContain('In words');
    expect(html).toContain('Chief accountant');
    expect(html).toContain('Cashier');
    expect(html).toContain('Một triệu năm trăm nghìn đồng chẵn');
    expect(html).toContain(formatMoney('1500000', 'en'));
  });
});
