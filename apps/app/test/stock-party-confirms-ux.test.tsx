// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral confirmation dialogs, shared busy guards, 375px flex-wrap, >= 44px touch targets,
// canonical Vietnamese approval copy, and vi/en i18n placeholder parity tests (Refs #8443).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import type { ReactElement, ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

interface Asked {
  title: string;
  description: string;
  confirm: string;
  cancel?: string;
  destructive?: boolean;
  disabled?: boolean;
  open?: boolean;
  render?: ReactElement<{ className?: string; disabled?: boolean; 'data-testid'?: string }>;
  onOpenChange?: (open: boolean) => void;
  onConfirm: () => void;
}

const asked = vi.hoisted(() => [] as Asked[]);
const calls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);
const clientCalls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);
const data = vi.hoisted(() => ({} as Record<string, unknown>));
const pendingFlags = vi.hoisted(() => ({ all: false, index: -1, counter: 0 }));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: Asked & { children?: ReactNode }) => {
    asked.push(props);
    return (
      <span
        data-confirm-stub={props.title}
        data-confirm-disabled={props.disabled ? 'true' : 'false'}
        data-confirm-destructive={props.destructive ? 'true' : 'false'}
      >
        {props.children}
      </span>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: undefined, ready: true }),
}));

vi.mock('../src/components/supplier-payable-panel.tsx', () => ({
  SupplierPayablePanel: () => null,
}));

vi.mock('../src/components/supplier-payments-panel.tsx', () => ({
  SupplierPaymentsPanel: () => null,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => true,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy((..._args: unknown[]) => Promise.resolve({}), {
      apply: (_t, _this, args: unknown[]) => {
        clientCalls.push({ path: path.join('.'), variables: args[0] });
        return Promise.resolve({});
      },
      get: (_t, prop: string) => {
        const here = [...path, prop];
        if (prop === 'queryOptions' || prop === 'mutationOptions' || prop === 'infiniteOptions') {
          return (options: object = {}) => ({ ...options, __path: path.join('.'), queryKey: [path.join('.')] });
        }
        if (prop === 'key') return () => path;
        return node(here);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: { invalidateQueries: () => Promise.resolve() },
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: undefined,
  useQuery: (options: { __path?: string }) => ({
    data: data[options.__path ?? ''],
    error: null,
    isPending: false,
    isLoading: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
  useInfiniteQuery: (options: { __path?: string }) => ({
    data: { pages: [{ items: (data[options.__path ?? ''] as unknown[] | undefined) ?? [], nextCursor: null }] },
    error: null,
    isPending: false,
    isFetching: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    refetch: () => Promise.resolve(),
    fetchNextPage: () => Promise.resolve(),
  }),
  useMutation: (options: { __path?: string; mutationFn?: (v?: unknown) => Promise<unknown> }) => {
    const idx = pendingFlags.counter;
    pendingFlags.counter += 1;
    const isPending = pendingFlags.all || pendingFlags.index === idx;
    return {
      mutate: (variables?: unknown) => {
        if (options.__path) calls.push({ path: options.__path, variables });
        if (options.mutationFn) void options.mutationFn(variables);
      },
      isPending,
      error: null,
      data: undefined,
      variables: undefined,
      reset: () => undefined,
    };
  },
}));

const { StockCounts } = await import('../src/components/stock-counts.tsx');
const { StockTransfersSection } = await import('../src/components/stock-transfers.tsx');
const { MergeParty } = await import('../src/components/party-edit.tsx');
const { VendorsPage } = await import('../src/routes/vendors.tsx');
const { CustomersPage } = await import('../src/routes/customers.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)(?:,[^}]*)?\}/g), (m) => m[1] ?? '').sort();
}

async function renderInOrgRoute(node: ReactNode, path = '/o/demo/stock'): Promise<string> {
  const root = createRootRoute();
  const orgRoute = createRoute({
    getParentRoute: () => root,
    path: '/o/$slug/$section',
    component: () => (
      <I18nProvider>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </I18nProvider>
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([orgRoute]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

const SRC = join(import.meta.dirname, '..', 'src');

beforeEach(() => {
  asked.length = 0;
  calls.length = 0;
  clientCalls.length = 0;
  pendingFlags.all = false;
  pendingFlags.index = -1;
  pendingFlags.counter = 0;
  for (const key of Object.keys(data)) delete data[key];
});

describe('Issue #8443 stock & party confirmations, busy guards, 375px layout, and canonical copy', () => {
  it('wraps stock-counts confirmPlain and cancel in ConfirmDialog naming count date and disables siblings while busy', async () => {
    data['stock.counts.list'] = [
      {
        id: 'cnt-1',
        countDate: '2026-12-10',
        status: 'draft',
        lossNormPercent: '0',
        note: null,
        surplus: '0',
        surplusVoucherId: null,
        surplusProposalId: null,
        lines: [
          {
            itemId: 'item-1',
            code: 'SP01',
            name: 'Cà phê hạt',
            unit: 'kg',
            bookQuantity: '10',
            countedQuantity: '10',
            difference: '0',
            unitCost: '100000',
            value: '0',
          },
        ],
      },
    ];

    await renderInOrgRoute(<StockCounts legalEntityId={undefined} ready canWrite />);

    expect(asked).toHaveLength(2);
    const confirmDialog = asked.find((a) => a.render?.props['data-testid'] === 'stock-count-confirm');
    const cancelDialog = asked.find((a) => a.render?.props['data-testid'] === 'stock-count-cancel');
    expect(confirmDialog).toBeDefined();
    expect(cancelDialog).toBeDefined();

    // Both name the formatted count date (10/12/2026 in vi locale).
    expect(confirmDialog?.title).toContain('10/12/2026');
    expect(confirmDialog?.description).toContain('10/12/2026');
    expect(confirmDialog?.render?.props.className).toContain('min-h-11');
    expect(cancelDialog?.title).toContain('10/12/2026');
    expect(cancelDialog?.description).toContain('10/12/2026');
    expect(cancelDialog?.destructive).toBe(true);
    expect(cancelDialog?.cancel).toBeTruthy();
    expect(cancelDialog?.render?.props.className).toContain('min-h-11');

    // No mutation fires on render; each fires only on onConfirm().
    expect(clientCalls).toHaveLength(0);
    confirmDialog?.onConfirm();
    expect(clientCalls).toEqual([{ path: 'stock.counts.confirmEmpty', variables: { countId: 'cnt-1' } }]);
    cancelDialog?.onConfirm();
    expect(clientCalls).toHaveLength(2);
    expect(clientCalls[1]).toEqual({ path: 'stock.counts.cancel', variables: { countId: 'cnt-1' } });

    // Shared busy guard: when only confirmPlain (mutation index 1) is pending, both sibling dialogs are disabled.
    asked.length = 0;
    pendingFlags.counter = 0;
    pendingFlags.index = 1;
    await renderInOrgRoute(<StockCounts legalEntityId={undefined} ready canWrite />);
    expect(asked).toHaveLength(2);
    for (const dialog of asked) {
      expect(dialog.disabled).toBe(true);
      expect(dialog.render?.props.disabled).toBe(true);
    }
  });

  it('wraps stock-transfers confirm and cancel in ConfirmDialog naming transfer no and warehouses with shared busy guard', async () => {
    const warehouses = [
      { id: 'wh-1', code: 'KHO-HCM', name: 'Kho TP.HCM', address: null, isDefault: true, active: true, legalEntityId: null },
      { id: 'wh-2', code: 'KHO-HN', name: 'Kho Hà Nội', address: null, isDefault: false, active: true, legalEntityId: null },
    ];
    const items = [
      {
        id: 'item-1',
        code: 'SP01',
        name: 'Cà phê hạt',
        unit: 'kg',
        onHand: '20',
        active: true,
        moves: 1,
        legalEntityId: null,
        trackLots: false,
      },
    ];
    data['stock.transfers.list'] = [
      {
        id: 'tr-1',
        transferNo: 'CK-2026-0001',
        transferDate: '2026-12-11',
        status: 'draft',
        reversed: false,
        fromWarehouseId: 'wh-1',
        fromWarehouseCode: 'KHO-HCM',
        fromWarehouseName: 'Kho TP.HCM',
        fromWarehouseAddress: null,
        toWarehouseId: 'wh-2',
        toWarehouseCode: 'KHO-HN',
        toWarehouseName: 'Kho Hà Nội',
        toWarehouseAddress: null,
        note: null,
        legalEntityName: 'Công ty Mẫu',
        legalEntityTaxCode: null,
        lines: [{ id: 'l-1', lineNo: 1, itemId: 'item-1', code: 'SP01', name: 'Cà phê hạt', unit: 'kg', quantity: '5', lotCode: null, expiryDate: null }],
      },
    ];
    data['stock.transfers.suggest'] = { explanation: 'Cân bằng', suggestions: [] };

    await renderInOrgRoute(
      <StockTransfersSection
        legalEntityId={undefined}
        ready
        items={items as never}
        warehouses={warehouses as never}
        canWrite
        canReverse
      />,
    );

    const confirmDialog = asked.find((a) => a.render?.props['data-testid'] === 'stock-transfer-confirm');
    const cancelDialog = asked.find((a) => a.render?.props['data-testid'] === 'stock-transfer-cancel');
    expect(confirmDialog).toBeDefined();
    expect(cancelDialog).toBeDefined();

    for (const dialog of [confirmDialog, cancelDialog]) {
      expect(dialog?.title).toContain('CK-2026-0001');
      expect(dialog?.description).toContain('CK-2026-0001');
      expect(dialog?.description).toContain('Kho TP.HCM');
      expect(dialog?.description).toContain('Kho Hà Nội');
      expect(dialog?.render?.props.className).toContain('min-h-11');
    }
    expect(cancelDialog?.destructive).toBe(true);
    expect(cancelDialog?.cancel).toBeTruthy();

    expect(clientCalls).toHaveLength(0);
    confirmDialog?.onConfirm();
    expect(clientCalls).toEqual([{ path: 'stock.transfers.confirm', variables: { transferId: 'tr-1' } }]);
    cancelDialog?.onConfirm();
    expect(clientCalls).toHaveLength(2);
    expect(clientCalls[1]).toEqual({ path: 'stock.transfers.cancel', variables: { transferId: 'tr-1' } });

    // Shared busy guard: when only confirmTransfer (mutation index 2) is pending, both Confirm and Cancel are disabled.
    asked.length = 0;
    pendingFlags.counter = 0;
    pendingFlags.index = 2;
    await renderInOrgRoute(
      <StockTransfersSection
        legalEntityId={undefined}
        ready
        items={items as never}
        warehouses={warehouses as never}
        canWrite
        canReverse
      />,
    );
    expect(asked).toHaveLength(2);
    for (const dialog of asked) {
      expect(dialog.disabled).toBe(true);
      expect(dialog.render?.props.disabled).toBe(true);
    }
  });

  it('guards vendors DuplicateHints merge with ConfirmDialog naming duplicate and kept party and adds flex-wrap + min-h-11 on action rows', async () => {
    data['org.get'] = { id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' };
    data['accounts.list'] = [];
    data['parties.duplicateHints'] = [
      {
        keep: { id: 'v-keep', name: 'Công ty An Khang', taxCode: '0101234564' },
        duplicate: { id: 'v-dup', name: 'An Khang Co', taxCode: null },
        reasons: ['name'],
      },
    ];
    data['parties.vendors'] = [
      {
        id: 'v-keep',
        name: 'Công ty An Khang',
        taxCode: '0101234564',
        address: 'TP.HCM',
        email: null,
        phone: null,
        version: 1,
        documentCount: 3,
        defaultAccount: null,
        duplicates: [],
      },
    ];

    const html = await renderInOrgRoute(<VendorsPage />, '/o/demo/vendors');

    expect(asked).toHaveLength(1);
    expect(asked[0]?.description).toContain('An Khang Co');
    expect(asked[0]?.description).toContain('Công ty An Khang (0101234564)');
    expect(asked[0]?.render?.props.className).toContain('min-h-11');

    expect(calls).toHaveLength(0);
    asked[0]?.onConfirm();
    expect(calls).toEqual([{ path: 'parties.markDuplicate', variables: { partyId: 'v-dup', keepId: 'v-keep' } }]);

    // VendorRow action cell uses flex-wrap and >= 44px touch targets.
    expect(html).toContain('flex flex-wrap justify-end gap-1');
  });

  it('renders MergeParty with controlled ConfirmDialog and min-h-11 controls', async () => {
    const party = { id: 'p-dup', name: 'Khách A (cũ)', taxCode: null, address: null, email: null, phone: null, version: 1, duplicates: [] };
    const kept = { id: 'p-keep', name: 'Công ty Khách A', taxCode: '0301234567', address: null, email: null, phone: null, version: 1, duplicates: [] };

    const html = await renderInOrgRoute(<MergeParty party={party} others={[party, kept]} ns="customers" />, '/o/demo/customers');

    expect(asked).toHaveLength(1);
    expect(asked[0]?.open).toBe(false);
    expect(asked[0]?.description).toContain('Khách A (cũ)');
    expect(html).toContain('data-testid="party-merge-submit"');
    expect(html).toContain('min-h-11');
  });

  it('wraps CustomersPage row actions with flex-wrap and >= 44px touch targets', async () => {
    data['org.get'] = { id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' };
    data['parties.customers'] = [
      {
        id: 'c-1',
        name: 'Công ty Minh Anh',
        taxCode: '0109999999',
        address: 'Hà Nội',
        email: null,
        phone: null,
        version: 1,
        invoiceCount: 2,
        lastInvoiceDate: '2026-12-01',
        receivable: '5000000',
        duplicates: [],
      },
    ];

    const html = await renderInOrgRoute(<CustomersPage />, '/o/demo/customers');
    expect(html).toContain('flex flex-wrap justify-end gap-1');
  });

  it('guards stock-opening-panel submit with ConfirmDialog showing date, item count, and total VND, and wraps stock.tsx action rows', () => {
    const openingSource = readFileSync(join(SRC, 'components/stock-opening-panel.tsx'), 'utf8');
    expect(openingSource).toContain("import { ConfirmDialog } from './confirm-dialog.tsx'");
    expect(openingSource).toContain("t('submitConfirm.title')");
    expect(openingSource).toContain("t('submitConfirm.description'");
    expect(openingSource).toContain('date: f.date(effectiveDate)');
    expect(openingSource).toContain('count: nonEmptyRows.length');
    expect(openingSource).toContain("total: f.money(draftTotal.toFixed(), 'VND')");
    expect(openingSource).toContain('disabled={record.isPending}');

    const stockSource = readFileSync(join(SRC, 'routes/stock.tsx'), 'utf8');
    expect(stockSource).toContain('className="flex flex-wrap justify-end gap-1"');
    expect(stockSource).toContain('className="mr-2 inline-flex flex-wrap items-center justify-end gap-2"');
    expect(stockSource).toContain('className="inline-flex flex-wrap items-center justify-end gap-2"');
  });

  it('aligns canonical Vietnamese approval copy and keeps vi/en placeholder parity', () => {
    expect(viMessages.riskControl.actions.openApprovals).toBe('Mở Chứng từ chờ duyệt');

    const pairs: Array<[string, string]> = [
      [viMessages.stock.counts.confirmPlainDialog.title, enMessages.stock.counts.confirmPlainDialog.title],
      [viMessages.stock.counts.confirmPlainDialog.description, enMessages.stock.counts.confirmPlainDialog.description],
      [viMessages.stock.counts.confirmPlainDialog.confirm, enMessages.stock.counts.confirmPlainDialog.confirm],
      [viMessages.stock.counts.cancelDraftDialog.title, enMessages.stock.counts.cancelDraftDialog.title],
      [viMessages.stock.counts.cancelDraftDialog.description, enMessages.stock.counts.cancelDraftDialog.description],
      [viMessages.stock.counts.cancelDraftDialog.confirm, enMessages.stock.counts.cancelDraftDialog.confirm],
      [viMessages.stock.counts.cancelDraftDialog.keep, enMessages.stock.counts.cancelDraftDialog.keep],
      [viMessages.stock.opening.submitConfirm.title, enMessages.stock.opening.submitConfirm.title],
      [viMessages.stock.opening.submitConfirm.description, enMessages.stock.opening.submitConfirm.description],
      [viMessages.stock.opening.submitConfirm.confirm, enMessages.stock.opening.submitConfirm.confirm],
      [viMessages.stock.transfers.confirmDialog.title, enMessages.stock.transfers.confirmDialog.title],
      [viMessages.stock.transfers.confirmDialog.description, enMessages.stock.transfers.confirmDialog.description],
      [viMessages.stock.transfers.confirmDialog.confirm, enMessages.stock.transfers.confirmDialog.confirm],
      [viMessages.stock.transfers.cancelDialog.title, enMessages.stock.transfers.cancelDialog.title],
      [viMessages.stock.transfers.cancelDialog.description, enMessages.stock.transfers.cancelDialog.description],
      [viMessages.stock.transfers.cancelDialog.confirm, enMessages.stock.transfers.cancelDialog.confirm],
      [viMessages.stock.transfers.cancelDialog.keep, enMessages.stock.transfers.cancelDialog.keep],
      [viMessages.vendors.mergeConfirmTitle, enMessages.vendors.mergeConfirmTitle],
      [viMessages.vendors.mergeConfirmDescription, enMessages.vendors.mergeConfirmDescription],
      [viMessages.vendors.mergeConfirmAction, enMessages.vendors.mergeConfirmAction],
      [viMessages.customers.mergeConfirmTitle, enMessages.customers.mergeConfirmTitle],
      [viMessages.customers.mergeConfirmDescription, enMessages.customers.mergeConfirmDescription],
      [viMessages.customers.mergeConfirmAction, enMessages.customers.mergeConfirmAction],
    ];

    for (const [viText, enText] of pairs) {
      expect(viText.trim()).not.toBe('');
      expect(enText.trim()).not.toBe('');
      expect(extractPlaceholders(viText)).toEqual(extractPlaceholders(enText));
      expect(viText.toLowerCase()).not.toContain('trợ lý');
    }
  });
});
