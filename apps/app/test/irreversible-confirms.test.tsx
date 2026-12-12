// SPDX-License-Identifier: AGPL-3.0-only
// Actions that cannot be taken back ask first (#8169): issuing an e-invoice, deleting a draft, locking a month, unmarking a filed VAT return
// and marking many invoices paid by bank. Each is wired through a confirm dialog: rendering it runs nothing, the dialog names what is acted on
// (buyer, total, period or month), and only its confirm answer runs the action (a double tap on the lock runs it once). The dialog is
// replaced by a stand-in that records what it was given; the dialog's own focus and keyboard behaviour is tested with the component.
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Asked {
  title: string;
  description: string;
  confirm: string;
  destructive?: boolean;
  disabled?: boolean;
  onConfirm: () => void;
}
const asked = vi.hoisted(() => [] as Asked[]);
const calls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);
const data = vi.hoisted(() => ({} as Record<string, unknown>));
const clientCalls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: Asked & { children?: unknown }) => {
    asked.push(props);
    return <span data-confirm-stub={props.title}>{props.children as never}</span>;
  },
}));
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ legalEntityId: null, ready: true }) }));
vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy((..._args: unknown[]) => Promise.resolve({}), {
      apply: (_t, _this, args: unknown[]) => {
        clientCalls.push({ path: path.join('.'), variables: args[0] });
        return Promise.resolve({ proposalId: 'p-new' });
      },
      get: (_t, prop: string) => {
        const here = [...path, prop];
        if (prop === 'queryOptions' || prop === 'mutationOptions' || prop === 'infiniteOptions') return (options: object = {}) => ({ ...options, __path: path.join('.'), queryKey: [path.join('.')] });
        if (prop === 'key') return () => path;
        return node(here);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: { invalidateQueries: () => Promise.resolve() },
    apiFetch: () => undefined,
    getCurrentOrg: () => null,
    errorMessage: String,
    isStepUpRequired: () => false,
  };
});
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __path?: string }) => ({ data: data[options.__path ?? ''], error: null, isLoading: false }),
  useInfiniteQuery: () => ({ data: undefined, hasNextPage: false, fetchNextPage: () => undefined, isFetchingNextPage: false }),
  useMutation: (options: { __path?: string }) => ({
    mutate: (variables: unknown) => calls.push({ path: options.__path ?? 'fn', variables }),
    isPending: false,
    error: null,
    variables: undefined,
    reset: () => undefined,
  }),
}));

const { PeriodLockPanel } = await import('../src/components/period-lock.tsx');
const { DraftDeleteAction, IssueAction } = await import('../src/routes/sales-invoices.tsx');
const { FiledReturn, PaymentChecks } = await import('../src/routes/vat.tsx');
const { BankMatchGroups } = await import('../src/components/bank-match-groups.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

async function render(node: React.ReactNode): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <I18nProvider>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </I18nProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

const draft = { id: '0192f0aa-1111-7222-8333-944445555777', total: '1500000', buyerName: 'Công ty An Phát', date: '2026-12-01' } as never;
const MONEY = /1[.,]500[.,]000/;
const DAY = /01[/-]12[/-]2026|2026-12-01/;

beforeEach(() => {
  asked.length = 0;
  calls.length = 0;
  clientCalls.length = 0;
  for (const key of Object.keys(data)) delete data[key];
});

describe('actions that cannot be taken back ask first', () => {
  it('issuing an e-invoice names the buyer and the total, and runs nothing until confirmed', async () => {
    await render(<IssueAction draft={draft} canApprove />);
    const dialog = asked.find((a) => /1[.,]500[.,]000/.test(a.title));
    expect(dialog, 'a dialog with the total').toBeDefined();
    expect(dialog?.description).toContain('Công ty An Phát');
    expect(dialog?.description).toMatch(DAY);
    expect(calls).toEqual([]);
    dialog?.onConfirm();
    expect(calls).toHaveLength(1);
  });

  it('deleting a draft names the buyer and the total, and deletes only when confirmed', async () => {
    const onDelete = vi.fn();
    await render(<DraftDeleteAction draft={draft} pending={false} onDelete={onDelete} />);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.title).toMatch(MONEY);
    expect(asked[0]?.description).toContain('Công ty An Phát');
    expect(asked[0]?.destructive).toBe(true);
    expect(onDelete).not.toHaveBeenCalled();
    asked[0]?.onConfirm();
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('locking a month names the month, locks only when confirmed, and a double tap locks once', async () => {
    data['org.get'] = { role: 'owner' };
    data['periodLock.state'] = { lockedThrough: '2024-12-31', nextMonth: '2025-01', lastMonth: '2024-12', unlockable: false, legalEntityId: null, updatedAt: null, updatedBy: null };
    await render(<PeriodLockPanel />);
    const dialog = asked.find((a) => a.title.includes('01/2025') || a.title.includes('2025-01'));
    expect(dialog, 'a dialog naming the month').toBeDefined();
    expect(calls).toEqual([]);
    dialog?.onConfirm();
    dialog?.onConfirm();
    expect(calls).toHaveLength(1);
  });

  it('unmarking a filed return names the period, and unmarks only when confirmed', async () => {
    const report = { period: { period: '2026-09' }, filed: { markedAt: '2026-10-20T00:00:00Z', carriedIn: '0', deductible: '0', carriedOut: '0', source: 'entered' }, indicators: [], carryForward: { amount: '0' } } as never;
    await render(<FiledReturn data={report} carried={null} deduct25="0" canFile legalEntityId={undefined} />);
    const dialog = asked.find((a) => a.title.includes('2026-09'));
    expect(dialog, 'a dialog naming the period').toBeDefined();
    expect(dialog?.destructive).toBe(true);
    expect(calls).toEqual([]);
    dialog?.onConfirm();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.variables).toMatchObject({ period: '2026-09' });
  });

  it('marking many invoices paid by bank names the count and the period, and marks only when confirmed', async () => {
    const report = {
      period: { period: '2026-09' },
      input: { documents: [{ id: 'd1', series: 'C26TAA', number: '1', issueDate: '2026-09-01', partyName: 'NCC A' }] },
      paymentChecks: {
        items: [{ documentId: 'd1', partyId: null, mark: null, suggestedVoucher: { id: 'v1', code: 'PC1', date: '2026-09-10' }, total: '1000000', vatAmount: '100000', paymentMethod: null, reason: null }],
        vatAtRisk: '100000',
        notDeductibleVat: '0',
        unchecked: 1,
      },
    } as never;
    await render(<PaymentChecks data={report} canMark legalEntityId={undefined} />);
    const dialog = asked.find((a) => a.description.includes('2026-09'));
    expect(dialog, 'a dialog naming the period').toBeDefined();
    expect(dialog?.title).toContain('1');
    expect(calls).toEqual([]);
    dialog?.onConfirm();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.variables).toEqual([{ documentId: 'd1', voucherId: 'v1' }]);
  });

  it('the batch of clean bank matches names the number of lines and the total, asks only on confirm, and a double tap runs it once (one request per line, not two runs)', async () => {
    const lineOf = (id: string, amount: string) => ({
      group: 'clean',
      bankAccount: '1121',
      line: { id, date: '2026-10-01', description: 'CK', amount, balance: null, reference: null, ambiguous: false, importId: 'i1', state: 'open' },
      voucher: { type: 'bank_credit', date: '2026-10-01', description: 'Thu tiền', counterAccount: '131', amount: amount.replace(/^-/, '') },
      suggested: { party: { id: `party-${id}`, name: 'NCC A' }, reason: 'name' },
      candidates: [],
    });
    data['bank.matchGroups'] = { clean: [lineOf('l1', '1500000'), lineOf('l2', '-2500000')], look: [], more: false };
    await render(<BankMatchGroups slug="demo" bankAccount="1121" month="2026-10" canApprove={false} />);
    const dialog = asked.find((a) => a.description.includes('2'));
    expect(dialog, 'a dialog with the count').toBeDefined();
    expect(dialog?.title).toContain('2');
    expect(dialog?.description).toMatch(/4[.,]000[.,]000/);
    expect(clientCalls).toEqual([]);
    dialog?.onConfirm();
    dialog?.onConfirm();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // One run asks once per listed line: two lines, two requests. A second run, which the double tap must not start, would make four.
    const asks = clientCalls.filter((c) => c.path === 'inbox.request');
    const lines = 2;
    expect(asks).toHaveLength(lines);
    expect(asks).not.toHaveLength(lines * 2);
  });
});
