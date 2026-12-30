// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR behavioral tests for #8549 (Accounting Deep Audit Round 4 — Package 4):
// - /vendors cursor pagination (nextVendorCursor, truncation notice with role="status" on <p>, min-h-11 Load more, error preservation, entity-switch reset)
// - party pickers in account-rules.tsx & finance-budgets-panels.tsx using orpc.parties.pick / PartyCombobox
// - <ConfirmDialog> & <LoadError> on opening-balance.tsx and opening-invoice-draft-panel.tsx
// - <ConfirmDialog> & visibilityState polling guard on misa-amis-push-panel.tsx and misa-amis-connections.tsx
// - Owner Directive #1210: retired finance_ly_ops_turn copy with full vi/en parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import type { ReactElement, ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MisaAmisPreview, Party } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { nextVendorCursor } from '../src/lib/parties.ts';

interface Asked {
  title: string;
  description: string;
  confirm: string;
  cancel?: string;
  destructive?: boolean;
  disabled?: boolean;
  open?: boolean;
  render?: ReactElement<{ className?: string; disabled?: boolean; 'data-testid'?: string }>;
  onConfirm: () => void;
}

const asked = vi.hoisted(() => [] as Asked[]);
const queryState = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  errors: {} as Record<string, unknown>,
  hasNextPage: false,
  infiniteError: null as unknown,
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: Asked & { children?: ReactNode }) => {
    asked.push(props);
    return (
      <span
        data-confirm-title={props.title}
        data-confirm-desc={props.description}
        data-confirm-disabled={props.disabled ? 'true' : 'false'}
        data-confirm-destructive={props.destructive ? 'true' : 'false'}
      >
        {props.children}
      </span>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: '00000000-0000-4000-8000-0000000000e1', ready: true }),
}));

vi.mock('../src/components/supplier-payable-panel.tsx', () => ({
  SupplierPayablePanel: () => null,
}));

vi.mock('../src/components/supplier-payments-panel.tsx', () => ({
  SupplierPaymentsPanel: () => null,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));

vi.mock('../src/components/ai-action-button.tsx', () => ({
  AiActionButton: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  useAiBlock: () => ({ kind: null, reason: null }),
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy((..._args: unknown[]) => Promise.resolve({}), {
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
    queryClient: { invalidateQueries: () => Promise.resolve(), resetQueries: () => Promise.resolve() },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'demo',
    isStepUpRequired: () => false,
  };
});

vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: undefined,
  useQuery: (options: { __path?: string }) => ({
    data: queryState.data[options.__path ?? ''],
    error: queryState.errors[options.__path ?? ''] ?? null,
    isPending: false,
    isLoading: false,
    isFetching: false,
    refetch: () => Promise.resolve(),
  }),
  useInfiniteQuery: (options: { __path?: string }) => ({
    data: { pages: [{ items: (queryState.data[options.__path ?? ''] as unknown[] | undefined) ?? [], more: queryState.hasNextPage }] },
    error: queryState.infiniteError,
    isPending: false,
    isLoading: false,
    isFetching: false,
    hasNextPage: queryState.hasNextPage,
    isFetchingNextPage: false,
    fetchNextPage: () => Promise.resolve(),
    refetch: () => Promise.resolve(),
  }),
  useMutation: () => ({
    mutate: () => undefined,
    reset: () => undefined,
    isPending: false,
    error: null,
    data: undefined,
    variables: undefined,
  }),
}));

const { VendorsPage } = await import('../src/routes/vendors.tsx');
const { OpeningInvoiceDraftPanel } = await import('../src/components/opening-invoice-draft-panel.tsx');
const { MisaAmisPushConfirm } = await import('../src/components/misa-amis-push-panel.tsx');
const { MisaAmisConnectionsCard } = await import('../src/routes/misa-amis-connections.tsx');

const SRC = join(import.meta.dirname, '..', 'src');

function makeVendor(id: string, name: string): Party {
  return {
    id,
    name,
    taxCode: '0101234564',
    address: 'TP.HCM',
    email: null,
    phone: null,
    version: 1,
    documentCount: 2,
    defaultAccount: null,
    duplicates: [],
  };
}

async function renderInOrg(element: ReactNode, path: string, locale: 'vi' | 'en' = 'vi') {
  const rootRoute = createRootRoute();
  const orgRoute = createRoute({ getParentRoute: () => rootRoute, path: '/$slug' });
  const leafRoute = createRoute({ getParentRoute: () => orgRoute, path: path.replace(/^\/[^/]+/, '') || '/', component: () => element });
  const router = createRouter({
    routeTree: rootRoute.addChildren([orgRoute.addChildren([leafRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToString(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <RouterProvider router={router} />
    </IntlProvider>,
  );
}

describe('#8549: vendors pagination, party pickers, ConfirmDialog/LoadError, and retired Ly copy', () => {
  beforeEach(() => {
    asked.length = 0;
    for (const k of Object.keys(queryState.data)) delete queryState.data[k];
    for (const k of Object.keys(queryState.errors)) delete queryState.errors[k];
    queryState.hasNextPage = false;
    queryState.infiniteError = null;
  });

  it('computes nextVendorCursor only when more is true and items is non-empty', () => {
    const v1 = makeVendor('00000000-0000-4000-8000-000000000001', 'NCC A');
    const v2 = makeVendor('00000000-0000-4000-8000-000000000002', 'NCC B');
    expect(nextVendorCursor({ items: [v1, v2], more: true })).toEqual({ name: 'NCC B', id: v2.id });
    expect(nextVendorCursor({ items: [v1, v2], more: false })).toBeUndefined();
    expect(nextVendorCursor({ items: [], more: true })).toBeUndefined();
  });

  it('renders /vendors with role="status" truncation notice on <p>, min-h-11 Load more button, and preserves rows on next-page error', async () => {
    queryState.data['org.get'] = { id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' };
    queryState.data['accounts.list'] = [];
    queryState.data['parties.duplicateHints'] = [];
    queryState.data['parties.vendors'] = [makeVendor('v-1', 'NCC Minh Anh')];
    queryState.hasNextPage = true;
    queryState.infiniteError = new Error('network hiccup');

    const html = await renderInOrg(<VendorsPage />, '/demo/vendors', 'vi');
    expect(html).toContain('NCC Minh Anh');
    expect(html).toMatch(/<p[^>]*role="status"[^>]*data-testid="vendors-more-status"[^>]*>/);
    expect(html).toContain('data-testid="vendors-load-more"');
    expect(html).toContain('min-h-11');
    // Error is shown without wiping loaded vendor rows.
    expect(html).toContain('network hiccup');
  });

  it('renders <LoadError /> instead of silent null when OpeningInvoiceDraftPanel fails to load', () => {
    queryState.errors['openingInvoice.list'] = new Error('load failed');
    const html = renderToString(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <OpeningInvoiceDraftPanel />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="opening-invoice-draft-error"');
    expect(html).toContain('load failed');
  });

  it('guards MisaAmisPushConfirm and MisaAmisConnectionsCard disconnect with ConfirmDialog', () => {
    const preview: MisaAmisPreview = {
      kind: 'purchase_services',
      vouchers: 3,
      ready: 3,
      blocked: 0,
      checkedAgainstAmis: true,
      purchasePurpose: '1',
      more: false,
      digest: 'a'.repeat(64),
      items: [],
      matchCheck: { state: 'done', failure: null, requestedAt: new Date().toISOString(), checkedAt: new Date().toISOString() },
    };
    renderToString(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MisaAmisPushConfirm
          result={preview}
          ask={{ kind: 'purchase_services', from: '2026-10-01', to: '2026-10-31', legalEntityId: '00000000-0000-4000-8000-0000000000e1', purchasePurpose: '1' }}
          connectionId="00000000-0000-4000-8000-0000000000c1"
          offer="ready"
        />
      </IntlProvider>,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.title).toBe(enMessages.misaAmisPush.confirmTitle);
    expect(asked[0]?.render?.props['data-testid']).toBe('misa-amis-push-start');
    expect(asked[0]?.render?.props.className).toContain('min-h-11');

    asked.length = 0;
    queryState.data['misaAmis.status'] = { offered: true, pushOffered: false, aspOffered: false, aspPushOffered: false };
    queryState.data['misaAmis.connections.list'] = [
      {
        id: 'k1',
        product: 'amis',
        connectionId: 'c1',
        legalEntityId: 'e1',
        displayName: 'MISA AMIS',
        status: 'active',
        connectedAt: '2026-11-03T00:00:00.000Z',
        lastTestState: null,
        lastTestedAt: null,
      },
    ];
    queryState.data['legalEntities.list'] = [
      { id: 'e1', name: 'Công ty Mẫu', kind: 'company', taxCode: '0100109100', parentId: null, isDefault: true, createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z' },
    ];
    renderToString(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <MisaAmisConnectionsCard role="owner" layout="inline" />
      </IntlProvider>,
    );
    const disconnectDialog = asked.find((d) => d.title === enMessages.misaAmisConnections.disconnectConfirmTitle);
    expect(disconnectDialog).toBeDefined();
    expect(disconnectDialog?.destructive).toBe(true);
    expect(disconnectDialog?.render?.props.className).toContain('min-h-11');
  });

  it('wires parties.pick in account-rules & finance-budgets-panels, ConfirmDialog in opening-balance, and visibilityState guard in misa-amis-connections', () => {
    const accountRulesSrc = readFileSync(join(SRC, 'routes/account-rules.tsx'), 'utf8');
    expect(accountRulesSrc).toContain('orpc.parties.pick.queryOptions');
    expect(accountRulesSrc).not.toContain('orpc.parties.list');

    const budgetsSrc = readFileSync(join(SRC, 'components/finance-budgets-panels.tsx'), 'utf8');
    expect(budgetsSrc).toContain('PartyCombobox');
    expect(budgetsSrc).not.toContain('orpc.parties.list');

    const openingSrc = readFileSync(join(SRC, 'routes/opening-balance.tsx'), 'utf8');
    expect(openingSrc).toContain("import { ConfirmDialog } from '../components/confirm-dialog.tsx'");
    expect(openingSrc).toContain("t('postConfirmTitle')");
    expect(openingSrc).toContain('data-testid="opening-balance-post-btn"');

    const misaConnSrc = readFileSync(join(SRC, 'routes/misa-amis-connections.tsx'), 'utf8');
    expect(misaConnSrc).toContain("document.visibilityState === 'hidden'");
  });

  it('retires residual conversational Ly wording in finance_ly_ops_turn with vi/en parity (#1210)', () => {
    const viText = viMessages.aiMeter.features.finance_ly_ops_turn;
    const enText = enMessages.aiMeter.features.finance_ly_ops_turn;
    expect(viText).not.toMatch(/Trao đổi|trực tiếp với đồng nghiệp Ly/i);
    expect(enText).not.toMatch(/Interactive finance operations drawer|coworker Ly/i);
    expect(viText).toContain('đã ngừng');
    expect(enText).toMatch(/retired|legacy/i);

    // Check vi/en key parity for all touched namespaces.
    const keys = (o: object, p = ''): string[] =>
      Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    for (const ns of ['vendors', 'openingBalance', 'openingInvoiceDraft', 'misaAmisPush', 'misaAmisConnections'] as const) {
      expect(keys(viMessages[ns]).sort()).toEqual(keys(enMessages[ns]).sort());
    }
  });
});
