// SPDX-License-Identifier: AGPL-3.0-only
// The closed columns of the deal board offer "Xem tất cả" (docs/plan/crm.md section 6: "Won and Lost show the last 30 days, with a
// link to the list for all"), rendered on the server with the board's answer seeded: Thắng and Thua each have the control with
// the stage in its accessible name, the open columns have none, and a board with no handler offers none.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { Board, Deal, PipelineStage } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (options?: { input?: unknown }) => ({ queryKey: options?.input === undefined ? path : [...path, options.input], queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryKey' || prop === 'key') return (options?: { input?: unknown }) => (options?.input === undefined ? path : [...path, options.input]);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), apiFetch: () => Promise.reject(new Error('not fetched')) };
});

const { DealBoard } = await import('../src/components/deal-board.tsx');

const stage = (id: string, name: string, kind: PipelineStage['kind'], position: number): PipelineStage => ({ id, name, kind, position, winProbability: kind === 'won' ? 100 : 0 });
const card: Deal = {
  id: '00000000-0000-4000-8000-000000000001',
  actorOrigin: 'ui',
  tainted: false,
  partyId: '00000000-0000-4000-8000-000000000010',
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000.00',
  currency: 'VND',
  stageId: 'new',
  stageKind: 'open',
  expectedClose: null,
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};
const board: Board = {
  columns: [
    { stage: stage('new', 'Mới', 'open', 1), count: 1, total: '15000000.00', truncated: false, cards: [card] },
    { stage: stage('won', 'Thắng', 'won', 2), count: 0, total: '0', truncated: false, cards: [] },
    { stage: stage('lost', 'Thua', 'lost', 3), count: 0, total: '0', truncated: false, cards: [] },
  ],
};

const emptyBoard: Board = { columns: board.columns.map((c) => ({ ...c, count: 0, total: '0', cards: [] })) };

function render(onShowAll: ((kind: 'won' | 'lost') => void) | undefined, locale: 'vi' | 'en' = 'vi', shown: Board = board, canEdit = true, members: { userId: string; displayName: string | null; email: string }[] = []): string {
  client.current.setQueryData(['crm', 'deals', 'board', {}], shown);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <DealBoard members={members} canEdit={canEdit} onAdd={() => undefined} onOpen={() => undefined} onShowAll={onShowAll} />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

// The markup of one column: from its own <section> to the next one.
const column = (html: string, name: string) => {
  const sections = html.split('<section').filter((part) => part.includes(`aria-label="${name}"`));
  expect(sections).toHaveLength(1);
  return sections[0] as string;
};

describe('the closed columns of the deal board', () => {
  it('offer "Xem tất cả" in Thắng and Thua, each named by its stage, and none in an open column', () => {
    const html = render(() => undefined);
    expect(html.match(/>Xem tất cả</g)).toHaveLength(2);
    // The accessible name starts with the visible words (a voice-control user says "Xem tất cả").
    expect(html).toContain('aria-label="Xem tất cả deal ở giai đoạn Thắng trong danh sách"');
    expect(html).toContain('aria-label="Xem tất cả deal ở giai đoạn Thua trong danh sách"');
    expect(column(html, 'Mới')).not.toContain('Xem tất cả');
    expect(column(html, 'Thắng')).toContain('>Xem tất cả<');
    expect(column(html, 'Thua')).toContain('>Xem tất cả<');
    // The closed column footer holds the 30-day label and the button.
    expect(column(html, 'Thắng')).toContain('30 ngày qua');
    expect(column(html, 'Thắng')).toContain('data-testid="deal-column-footer"');
  });

  it('says the same in English', () => {
    const html = render(() => undefined, 'en');
    expect(html.match(/>Show all</g)).toHaveLength(2);
    expect(html).toContain('aria-label="Show all deals of the stage Thắng in the list"');
    expect(column(html, 'Thắng')).toContain('Last 30 days');
  });

  it('offers nothing where the page gives no way to open the list', () => {
    const html = render(undefined);
    expect(html).not.toContain('Xem tất cả');
    expect(column(html, 'Thắng')).toContain('30 ngày qua');
  });
});

describe('the layout and the empty state of the deal board (#3647, #10328)', () => {
  it('gives each stage its own side-by-side column with sticky footers, inline + on open stages, and no top forecast prose (#10328)', () => {
    const html = render(() => undefined);
    expect(html).not.toContain('data-testid="deal-board-forecast"');
    expect(html).not.toContain('data-testid="deal-closed-cell"');
    expect(html.indexOf('aria-label="Mới"')).toBeLessThan(html.indexOf('aria-label="Thắng"'));
    expect(html.indexOf('aria-label="Thắng"')).toBeLessThan(html.indexOf('aria-label="Thua"'));
    // Open stage has + quick-add button and weighted forecast footer; closed stages do not have +.
    const openCol = column(html, 'Mới');
    expect(openCol).toContain('data-testid="deal-column-add"');
    expect(openCol).toContain('aria-label="Thêm deal vào giai đoạn Mới"');
    expect(openCol).toContain('data-testid="deal-column-forecast"');
    expect(openCol).toContain('Tổng');
    expect(openCol).toContain('Dự báo (0%)');
    expect(column(html, 'Thắng')).not.toContain('data-testid="deal-column-add"');
    expect(column(html, 'Thua')).not.toContain('data-testid="deal-column-add"');
    expect(html.match(/>Xem tất cả</g)).toHaveLength(2);
  });

  it('names each column by its heading, under the screen title, and does not repeat the name on its list', () => {
    const html = render(undefined);
    expect(html).toMatch(/<h2[^>]*>.*?Thắng.*?<\/h2>/);
    expect(html).not.toContain('<h3');
    expect(column(html, 'Mới')).not.toMatch(/<ul[^>]*aria-label/);
  });

  it('with no deal and no filter says so and offers the one action and the customer import, instead of empty columns', () => {
    const html = render(undefined, 'vi', emptyBoard);
    expect(html).toContain('Bảng chưa có deal nào.');
    expect(html).toContain('>Thêm deal<');
    expect(html).toContain('>Nhập khách hàng từ tệp<');
    expect(html).not.toContain('data-testid="deal-board"');
  });

  it('says the same in English', () => {
    const html = render(undefined, 'en', emptyBoard);
    expect(html).toContain('The board has no deals yet.');
    expect(html).toContain('>Add deal<');
    expect(html).toContain('>Import customers from a file<');
  });

  it('offers a viewer no action', () => {
    const html = render(undefined, 'vi', emptyBoard, false);
    expect(html).toContain('Bảng chưa có deal nào.');
    expect(html).not.toContain('Thêm deal');
    expect(html).not.toContain('Nhập khách hàng');
  });
});

describe('the card of the deal board (#3648, #10328)', () => {
  const withCard = (over: Partial<Deal>): Board => ({ columns: board.columns.map((c, i) => (i === 0 ? { ...c, cards: [{ ...card, ...over }] } : c)) });

  it('is one click target that opens the deal, removes raw <select>, and exposes the stage action menu button', () => {
    const html = render(undefined);
    expect(html).toContain('data-testid="deal-card-open"');
    expect(html).toContain('role="button"');
    // Named by its content, which holds the customer and the amount too.
    expect(html).not.toContain('aria-label="Mở deal');
    for (const word of ['>Sửa<', '>Báo giá<', '>Lịch hẹn<']) expect(html).not.toContain(word);
    // No inline <select>; stage moves use the accessible ... action menu button.
    expect(html).not.toContain('<select');
    expect(html).toContain('data-testid="deal-card-actions"');
    expect(html).toContain('aria-label="Chuyển giai đoạn cho deal Gói kế toán năm"');
  });

  it('keeps the AI mark\'s long hint out of the card\'s name and gives it as the card\'s description (#4163)', () => {
    const marked = render(undefined, 'vi', withCard({ actorOrigin: 'mcp', tainted: true }));
    const open = /<div[^>]*data-testid="deal-card-open"[^>]*>/.exec(marked)?.[0] ?? '';
    const describedBy = /aria-describedby="([^"]+)"/.exec(open)?.[1];
    expect(describedBy).toBeTruthy();
    // The hint sits in a hidden element the card points at, not in screen-reader text inside the card's name.
    expect(marked).toContain(`<span id="${describedBy}" hidden="">`);
    expect(marked).not.toContain('sr-only');
    // The short label stays in the name.
    expect(marked).toContain('Do đồng nghiệp AI viết');
    // A person's own card has no description and no hidden hint.
    const own = render(undefined);
    expect(own).not.toContain('aria-describedby');
    expect(own).not.toContain('hidden=""');
  });

  it("shows the owner's name, or that there is none", () => {
    expect(render(undefined)).toContain('Chưa có người phụ trách');
    const owned = render(undefined, 'vi', withCard({ ownerUserId: 'u1' }), true, [{ userId: 'u1', displayName: 'Lan', email: 'lan@example.test' }]);
    expect(owned).toContain('Phụ trách: Lan');
    expect(render(undefined, 'en', withCard({ ownerUserId: 'u1' }), true, [{ userId: 'u1', displayName: null, email: 'lan@example.test' }])).toContain('Owner: lan@example.test');
  });

  it('shows the next step the server raised, in words, not only a badge', () => {
    const html = render(undefined, 'vi', withCard({ followUp: { id: '00000000-0000-4000-8000-0000000000f1', reason: 'past_close', sinceOn: '2026-11-10' } }));
    expect(html).toContain('data-testid="deal-card-next"');
    expect(html).toContain('Nhắc: đã quá ngày dự kiến chốt 10/11/2026');
    expect(render(undefined)).not.toContain('deal-card-next');
  });

  it('writes relative close wording with full dd/mm/yyyy in aria-label, and says "Quá hạn" in words when past (#3649, #10328)', () => {
    const late = render(undefined, 'vi', withCard({ expectedClose: '2020-01-31' }));
    expect(late).toContain('aria-label="Quá hạn, dự kiến chốt 31/01/2020"');
    expect(late).toMatch(/Quá hạn \d+ ngày/);
    expect(late).not.toContain('>2020-01-31<');
    const later = render(undefined, 'vi', withCard({ expectedClose: '2999-01-31' }));
    expect(later).toContain('aria-label="Dự kiến chốt 31/01/2999"');
    expect(later).toMatch(/Còn \d+ ngày/);
    expect(later).not.toContain('Quá hạn');
    const enLate = render(undefined, 'en', withCard({ expectedClose: '2020-01-31' }));
    expect(enLate).toContain('aria-label="Overdue, expected to close 31/01/2020"');
    expect(enLate).toMatch(/\d+d overdue/);
  });
});

describe('the UX upgrades of the deal board (#9225)', () => {
  it('adds horizontal scroll fade, per-column content-visibility containment, tabular counts, 44px mobile Show all, and lifted drag card classes', () => {
    const html = render(() => undefined);
    expect(html).toMatch(/scroll-fade-x[^>]*data-testid="deal-board"|data-testid="deal-board"[^>]*scroll-fade-x/);
    const col = column(html, 'Mới');
    expect(col).toContain('[content-visibility:auto]');
    expect(col).toContain('[contain-intrinsic-size:auto_280px_auto_520px]');
    expect(col).toContain('not-supports-[content-visibility:auto]:[contain:layout_style_paint]');
    expect(col).toContain('tabular-nums');
    expect(column(html, 'Thắng')).toContain('max-md:min-h-11');
    expect(col).toContain('data-[dragging=true]:shadow-sm');
    expect(col).toContain('motion-safe:data-[dragging=true]:-translate-y-0.5');
    expect(col).toContain('motion-safe:data-[dragging=true]:scale-[1.01]');
    expect(col).toContain('motion-safe:transition-[transform,box-shadow,opacity,border-color]');
  });
});
