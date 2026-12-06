// SPDX-License-Identifier: AGPL-3.0-only
// Ly's offer to offset the input VAT against the output VAT once the period's return is filed (#6766 step 2), rendered on the server in Vietnamese and English: the finance coworker is named, the text says what
// the voucher is and that a person approves it in the Inbox (nothing posts from here), the button is 44 px high, a refusal of the server reads in the member's language, and once the proposal exists the panel
// points to it in the Inbox instead of offering again.
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const check = vi.hoisted(() => ({ current: undefined as undefined | { period: string; filed: boolean; offset: string; inputAfter: string; carriedOut: string | null; differs: boolean } }));
const mutation = vi.hoisted(() => ({ current: { mutate: () => undefined, isPending: false, error: null as unknown, data: undefined as undefined | { proposalId: string } } }));

vi.mock('../src/lib/api.ts', () => ({
  orpc: { inbox: { request: { mutationOptions: () => ({}) } }, vat: { offsetCheck: { queryOptions: () => ({ queryKey: ['offset-check'], queryFn: () => Promise.resolve(null) }) } } },
  client: {},
  queryClient: { invalidateQueries: () => Promise.resolve() },
  apiFetch: () => undefined,
  getCurrentOrg: () => null,
  errorMessage: (error: unknown) => String((error as { message?: string } | null)?.message ?? error),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: check.current }),
  useMutation: () => mutation.current,
  useInfiniteQuery: () => ({ data: undefined }),
}));

const { VatOffsetPanel } = await import('../src/routes/vat.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { COWORKERS } = await import('../src/i18n/brand.ts');

async function render(locale: 'vi' | 'en'): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <I18nProvider>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <VatOffsetPanel slug="demo" period="2026-09" legalEntityId={undefined} />
        </IntlProvider>
      </I18nProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

beforeEach(() => {
  check.current = undefined;
  mutation.current = { mutate: () => undefined, isPending: false, error: null, data: undefined };
});

describe("Ly's offer to offset the VAT of a filed period", () => {
  it('names the coworker, says what the voucher is and that a person approves it, and has a 44 px button', async () => {
    const en = await render('en');
    expect(en).toContain('data-testid="vat-offset-propose"');
    expect(en).toContain(`${COWORKERS.finance}, your AI coworker, proposes offsetting the VAT of 2026-09`);
    expect(en).toContain('Dr 3331 / Cr 133 for the smaller of the two balances');
    expect(en).toContain('nothing posts on its own');
    expect(en).toMatch(/<button[^>]*class="[^"]*min-h-11[^"]*"[^>]*>.*Propose the offset/);
    const vi = await render('vi');
    expect(vi).toContain(`Đồng nghiệp AI ${COWORKERS.finance} đề xuất bù trừ thuế GTGT kỳ 2026-09`);
    expect(vi).toContain('Nợ TK 3331 / Có TK 133');
    expect(vi).toContain('không có gì tự ghi sổ');
    expect(vi).toContain('Tạo đề xuất bù trừ');
  });

  it('sets what 133 holds after the offset beside the return\'s [43] and warns when they differ', async () => {
    check.current = { period: '2026-09', filed: true, offset: '550000', inputAfter: '150000', carriedOut: '0', differs: true };
    const en = await render('en');
    expect(en).toContain('data-testid="vat-offset-check" data-differs="true"');
    expect(en).toContain('After the offset, account 133 holds');
    expect(en).toMatch(/150[.,]000/);
    expect(en).toContain('These two figures differ');
    expect(en).toContain('role="status"');
    const vi = await render('vi');
    expect(vi).toContain('Sau bù trừ, TK 133 còn');
    expect(vi).toContain('Hai số này khác nhau');
  });

  it('shows the two figures without a warning when they agree, and nothing while the check has not come or the return is not filed', async () => {
    check.current = { period: '2026-09', filed: true, offset: '0', inputAfter: '0', carriedOut: '0', differs: false };
    const same = await render('en');
    expect(same).toContain('data-testid="vat-offset-check" data-differs="false"');
    expect(same).not.toContain('These two figures differ');
    check.current = { period: '2026-09', filed: false, offset: '0', inputAfter: '0', carriedOut: null, differs: false };
    expect(await render('en')).not.toContain('vat-offset-check');
    check.current = undefined;
    const none = await render('vi');
    expect(none).not.toContain('vat-offset-check');
    expect(none).toContain('data-testid="vat-offset-propose"');
  });

  it("shows the server's refusal and keeps the offer", async () => {
    mutation.current = { ...mutation.current, error: new Error('Đã có đề xuất bù trừ thuế GTGT của kỳ này đang chờ duyệt.') };
    const vi = await render('vi');
    expect(vi).toContain('Đã có đề xuất bù trừ thuế GTGT của kỳ này đang chờ duyệt.');
    expect(vi).toContain('data-testid="vat-offset-propose"');
  });

  it('points to the proposal in the Inbox once it exists, and offers nothing more', async () => {
    mutation.current = { ...mutation.current, data: { proposalId: '0192f0aa-1111-7222-8333-944445555777' } };
    const en = await render('en');
    expect(en).toContain('data-testid="vat-offset-created"');
    expect(en).toContain('Created a proposal to offset the VAT of 2026-09.');
    expect(en).toContain('href="/o/demo/inbox/0192f0aa-1111-7222-8333-944445555777"');
    expect(en).not.toContain('data-testid="vat-offset-propose"');
  });
});
