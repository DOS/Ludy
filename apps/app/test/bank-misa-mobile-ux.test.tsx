// SPDX-License-Identifier: AGPL-3.0-only
// Behavioral confirmation, >= 44px mobile touch target, 375px layout, and i18n placeholder parity tests
// across Bank Match, Bank Matched, Bank Account Numbers, Export Template Drawer, and MISA Goods Codes (Refs #8362).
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
  destructive?: boolean;
  disabled?: boolean;
  render?: ReactElement<{ onClick?: unknown }>;
  onOpenChange?: (open: boolean) => void;
  finalFocus?: unknown;
  onConfirm: () => void;
}

const asked = vi.hoisted(() => [] as Asked[]);
const calls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);
const clientCalls = vi.hoisted(() => [] as Array<{ path: string; variables: unknown }>);
const data = vi.hoisted(() => ({} as Record<string, unknown>));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: Asked & { children?: ReactNode }) => {
    asked.push(props);
    return <span data-confirm-stub={props.title}>{props.children}</span>;
  },
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-sheet-stub="true">{children}</div> : null),
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: undefined, ready: true }),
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
    apiFetch: () => Promise.resolve(new Response()),
    getCurrentOrg: () => 'demo',
    errorMessage: String,
    isStepUpRequired: () => false,
    uploadFiles: () => Promise.resolve({ files: [] }),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __path?: string }) => ({
    data: data[options.__path ?? ''],
    error: null,
    isLoading: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
  useQueries: ({ queries }: { queries: ReadonlyArray<{ __path?: string }> }) =>
    queries.map((options) => ({
      data: data[options.__path ?? ''],
      error: null,
      isLoading: false,
      isFetching: false,
      refetch: () => Promise.resolve(),
    })),
  useMutation: (options: { __path?: string }) => ({
    mutate: (variables: unknown) => calls.push({ path: options.__path ?? 'fn', variables }),
    isPending: false,
    error: null,
    variables: undefined,
    reset: () => undefined,
  }),
}));

const { BankPage } = await import('../src/routes/bank.tsx');
const { BankMatchedPage } = await import('../src/routes/bank-matched.tsx');
const { BankAccountNumbersCard } = await import('../src/routes/bank-account-numbers.tsx');
const { ExportTemplateDrawer } = await import('../src/components/export-template-drawer.tsx');
const { MisaGoodsCodesCard } = await import('../src/routes/misa-goods-codes.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

function extractPlaceholders(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

async function renderInOrgRoute(node: ReactNode, path = '/demo/bank'): Promise<string> {
  const root = createRootRoute();
  const orgRoute = createRoute({
    getParentRoute: () => root,
    path: '/$slug/$section',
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

beforeEach(() => {
  asked.length = 0;
  calls.length = 0;
  clientCalls.length = 0;
  for (const key of Object.keys(data)) delete data[key];
});

describe('Issue #8362 destructive confirmations, >= 44px mobile touch targets, and 375px layout', () => {
  it('guards bank.tsx unlinkVoucher with ConfirmDialog destructive and adds >= 44px targets on action links and proposal badge', async () => {
    data['org.get'] = { id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' };
    data['accounts.list'] = [
      { code: '1121', name: 'Vietcombank', parentCode: '112', rootCode: '112', active: true, custom: false },
    ];
    data['bank.lines'] = {
      lines: [
        {
          id: 'line-matched',
          date: '2026-12-01',
          description: 'Thu tien khach hang',
          amount: '5000000',
          balance: '10000000',
          reference: 'REF-1',
          status: 'new',
          state: { status: 'matched', code: 'BC-2026-001', linkId: 'link-123' },
        },
        {
          id: 'line-proposed',
          date: '2026-12-02',
          description: 'Thanh toan nha cung cap',
          amount: '-2000000',
          balance: '8000000',
          reference: 'REF-2',
          status: 'new',
          state: { status: 'proposed', proposalId: 'prop-456' },
        },
      ],
      total: '3000000',
      breaks: [],
      feedSkipped: null,
    };

    const html = await renderInOrgRoute(<BankPage />, '/demo/bank');

    // First render + opening/canceling does not unlink.
    expect(clientCalls).toHaveLength(0);
    const unlinkDialog = asked.find((entry) => entry.title === viMessages.bank.unlinkConfirmTitle);
    expect(unlinkDialog).toBeDefined();
    expect(unlinkDialog?.destructive).toBe(true);
    expect(unlinkDialog?.description).toContain('BC-2026-001');
    expect(unlinkDialog?.render?.props.onClick).toBeUndefined();

    unlinkDialog?.onOpenChange?.(true);
    unlinkDialog?.onOpenChange?.(false);
    expect(clientCalls).toHaveLength(0);

    // Confirming sends exactly one unlinkVoucher call for link-123.
    unlinkDialog?.onConfirm();
    expect(clientCalls).toEqual([{ path: 'bank.unlinkVoucher', variables: { linkId: 'link-123' } }]);

    // Standalone action links and proposal badge carry >= 44px mobile touch target classes.
    expect(html).toMatch(/href="\/demo\/bank\/matched"[^>]*min-h-11|min-h-11[^>]*href="\/demo\/bank\/matched"/);
    expect(html).toMatch(/href="\/demo\/settings\/connections#bank-account-numbers"[^>]*min-h-11|min-h-11[^>]*href="\/demo\/settings\/connections#bank-account-numbers"/);
    expect(html).toMatch(/href="\/demo\/inbox\/prop-456"[^>]*min-h-11|min-h-11[^>]*href="\/demo\/inbox\/prop-456"/);
  });

  it('guards bank-matched.tsx unlinkVoucher with ConfirmDialog destructive and adds >= 44px targets on standalone links', async () => {
    data['org.get'] = { id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' };
    data['accounts.list'] = [
      { code: '1121', name: 'Vietcombank', parentCode: '112', rootCode: '112', active: true, custom: false },
    ];
    data['bank.matched'] = {
      items: [
        {
          linkId: 'link-999',
          line: { id: 'line-1', date: '2026-12-03', description: 'Chuyen khoan', amount: '1200000' },
          voucher: { id: 'v-1', code: 'BC-2026-099', date: '2026-12-03', journalEntryId: 'je-1' },
          party: { name: 'Cong ty Minh Anh' },
          approvedBy: { name: 'Lan' },
          approvedAt: '2026-12-03T10:00:00.000Z',
          proposalId: 'prop-999',
          matchedBy: { kind: 'manual' },
          reversal: null,
        },
      ],
      more: false,
    };

    const html = await renderInOrgRoute(<BankMatchedPage />, '/demo/bank-matched');

    expect(clientCalls).toHaveLength(0);
    const unlinkDialog = asked.find((entry) => entry.title === viMessages.bank.matched.unlinkConfirmTitle);
    expect(unlinkDialog).toBeDefined();
    expect(unlinkDialog?.destructive).toBe(true);
    expect(unlinkDialog?.description).toContain('BC-2026-099');
    expect(unlinkDialog?.render?.props.onClick).toBeUndefined();

    unlinkDialog?.onOpenChange?.(true);
    unlinkDialog?.onOpenChange?.(false);
    expect(clientCalls).toHaveLength(0);

    unlinkDialog?.onConfirm();
    expect(clientCalls).toEqual([{ path: 'bank.unlinkVoucher', variables: { linkId: 'link-999' } }]);

    expect(html).toMatch(/href="\/demo\/bank"[^>]*min-h-11|min-h-11[^>]*href="\/demo\/bank"/);
    expect(html).toMatch(/href="\/demo\/inbox\/prop-999"[^>]*min-h-11|min-h-11[^>]*href="\/demo\/inbox\/prop-999"/);
  });

  it('guards bankAccountNumbers.clear with ConfirmDialog destructive naming the account number and preserves finalFocus', async () => {
    data['bankAccountNumbers.list'] = [
      { id: 'num-1', bankAccount: '1121', accountNumber: '0123456789', bankCode: 'VCB', legalEntityId: 'le-1' },
    ];
    data['accounts.list'] = [
      { code: '1121', name: 'Vietcombank', parentCode: '112', rootCode: '112', active: true, custom: false },
    ];
    data['legalEntities.list'] = [{ id: 'le-1', name: 'Cong ty Demo' }];

    await renderInOrgRoute(<BankAccountNumbersCard canManage />, '/demo/settings');

    expect(calls).toHaveLength(0);
    const removeDialog = asked.find((entry) => entry.title === viMessages.bankAccountNumbers.removeConfirmTitle);
    expect(removeDialog).toBeDefined();
    expect(removeDialog?.destructive).toBe(true);
    expect(removeDialog?.description).toContain('0123456789');
    expect(removeDialog?.render?.props.onClick).toBeUndefined();
    expect(typeof removeDialog?.finalFocus).toBe('function');

    removeDialog?.onOpenChange?.(true);
    removeDialog?.onOpenChange?.(false);
    expect(calls).toHaveLength(0);

    removeDialog?.onConfirm();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('bankAccountNumbers.clear');
    expect((calls[0]?.variables as { id?: string } | undefined)?.id).toBe('num-1');
  });

  it('guards exportTemplates.delete with ConfirmDialog destructive naming the template', async () => {
    data['exportTemplates.list'] = {
      presets: [],
      templates: [
        {
          id: 'tpl-1',
          name: 'Mau MISA rieng',
          voucherKind: 'purchase',
          sheetName: 'MuaHang',
          dateFormat: 'DD/MM/YYYY',
          columns: [],
        },
      ],
    };

    await renderInOrgRoute(
      <ExportTemplateDrawer open onOpenChange={() => undefined} voucherKind="purchase" canManage />,
      '/demo/vouchers',
    );

    expect(calls).toHaveLength(0);
    const deleteDialog = asked.find((entry) => entry.title === viMessages.exportTemplates.deleteConfirmTitle);
    expect(deleteDialog).toBeDefined();
    expect(deleteDialog?.destructive).toBe(true);
    expect(deleteDialog?.description).toContain('Mau MISA rieng');
    expect(deleteDialog?.render?.props.onClick).toBeUndefined();

    deleteDialog?.onOpenChange?.(true);
    deleteDialog?.onOpenChange?.(false);
    expect(calls).toHaveLength(0);

    deleteDialog?.onConfirm();
    expect(calls).toEqual([{ path: 'exportTemplates.delete', variables: { id: 'tpl-1' } }]);
  });

  it('wraps MISA Goods Codes rows with flex-wrap for 375px viewports and guards reset with ConfirmDialog destructive', async () => {
    data['accounts.list'] = [
      { code: '152', name: 'Nguyen lieu, vat lieu', parentCode: null, rootCode: '152', active: true, custom: false },
    ];
    data['misaGoodsCodes.list'] = [
      { accountCode: '152', itemCode: 'VT01', warehouseCode: 'KHO1', updatedAt: '2026-12-01T00:00:00.000Z' },
    ];

    const html = await renderInOrgRoute(<MisaGoodsCodesCard canManage />, '/demo/settings');

    expect(html).toContain('flex-wrap items-center justify-between');
    expect(calls).toHaveLength(0);
    const resetDialog = asked.find((entry) => entry.title === viMessages.misaGoods.resetConfirmTitle);
    expect(resetDialog).toBeDefined();
    expect(resetDialog?.destructive).toBe(true);
    expect(resetDialog?.description).toContain('152');
    expect(resetDialog?.render?.props.onClick).toBeUndefined();

    resetDialog?.onOpenChange?.(true);
    resetDialog?.onOpenChange?.(false);
    expect(calls).toHaveLength(0);

    resetDialog?.onConfirm();
    expect(calls).toEqual([{ path: 'misaGoodsCodes.remove', variables: { accountCode: '152' } }]);
  });

  it('maintains vi/en placeholder parity and plain SME copy for all new confirmation messages', () => {
    const pairs: Array<[string, string]> = [
      [viMessages.bank.unlinkConfirmTitle, enMessages.bank.unlinkConfirmTitle],
      [viMessages.bank.unlinkConfirmDesc, enMessages.bank.unlinkConfirmDesc],
      [viMessages.bank.unlinkConfirmBtn, enMessages.bank.unlinkConfirmBtn],
      [viMessages.bank.matched.unlinkConfirmTitle, enMessages.bank.matched.unlinkConfirmTitle],
      [viMessages.bank.matched.unlinkConfirmDesc, enMessages.bank.matched.unlinkConfirmDesc],
      [viMessages.bank.matched.unlinkConfirmBtn, enMessages.bank.matched.unlinkConfirmBtn],
      [viMessages.bankAccountNumbers.removeConfirmTitle, enMessages.bankAccountNumbers.removeConfirmTitle],
      [viMessages.bankAccountNumbers.removeConfirmDesc, enMessages.bankAccountNumbers.removeConfirmDesc],
      [viMessages.bankAccountNumbers.removeConfirmBtn, enMessages.bankAccountNumbers.removeConfirmBtn],
      [viMessages.exportTemplates.deleteTemplateOf, enMessages.exportTemplates.deleteTemplateOf],
      [viMessages.exportTemplates.deleteConfirmTitle, enMessages.exportTemplates.deleteConfirmTitle],
      [viMessages.exportTemplates.deleteConfirmDesc, enMessages.exportTemplates.deleteConfirmDesc],
      [viMessages.exportTemplates.deleteConfirmBtn, enMessages.exportTemplates.deleteConfirmBtn],
      [viMessages.misaGoods.resetConfirmTitle, enMessages.misaGoods.resetConfirmTitle],
      [viMessages.misaGoods.resetConfirmDesc, enMessages.misaGoods.resetConfirmDesc],
      [viMessages.misaGoods.resetConfirmBtn, enMessages.misaGoods.resetConfirmBtn],
    ];

    for (const [viText, enText] of pairs) {
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(viText)).toEqual(extractPlaceholders(enText));
      expect(viText.toLowerCase()).not.toContain('trợ lý');
    }
  });

  it('shows read-only empty custom template copy when user cannot manage templates (#13621)', async () => {
    data['exportTemplates.list'] = { presets: [], templates: [] };

    const readOnlyHtml = await renderInOrgRoute(
      <ExportTemplateDrawer open onOpenChange={() => undefined} voucherKind="purchase" canManage={false} />,
      '/demo/vouchers',
    );
    expect(readOnlyHtml).toContain(viMessages.exportTemplates.emptyCustomReadOnly);
    expect(readOnlyHtml).not.toContain(viMessages.exportTemplates.emptyCustom);
    expect(readOnlyHtml.toLowerCase()).not.toContain('nhân bản');

    const managerHtml = await renderInOrgRoute(
      <ExportTemplateDrawer open onOpenChange={() => undefined} voucherKind="purchase" canManage />,
      '/demo/vouchers',
    );
    expect(managerHtml).toContain(viMessages.exportTemplates.emptyCustom);

    expect(enMessages.exportTemplates.emptyCustomReadOnly).toBe('No custom templates yet.');
    expect(enMessages.exportTemplates.emptyCustomReadOnly.toLowerCase()).not.toContain('clone');
  });
});
