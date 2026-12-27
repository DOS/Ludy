// SPDX-License-Identifier: AGPL-3.0-only
// Unit and Node-safe mounted DOM tests for Tingee Payment Collection Slice 2 UI (Issue #9533):
// Settings TingeeCollectionCard, InvoiceCollectionPanel (native Popover API, VietQR, live badges),
// PartnerVirtualAccountCard, decimal.js money normalization, EN/VI i18n parity, and Vy-only compliance.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentCollectionIntentView, VirtualAccountAssignmentView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildReminderCollectionSnippet,
  buildSandboxCollectionLinkPayload,
  buildSandboxVirtualAccountPayload,
  collectionWebhookUrl,
  deriveCollectionTrackingSummary,
  findActiveVirtualAccount,
  normalizeCollectionAmount,
  sanitizeBankAccountName,
} from '../src/lib/tingee-collection.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORG_ID = '0195a1b2-c3d4-7000-8000-000000000001';
const PARTY_ID = '0195a1b2-c3d4-7000-8000-000000000002';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  intents: [] as PaymentCollectionIntentView[],
  vas: [] as VirtualAccountAssignmentView[],
  connections: [] as Array<{ id: string; provider: string; displayName: string; status: string }>,
  mutations: [] as Array<{ path: string; input: unknown }>,
  queries: [] as Array<{ path: string; input: unknown }>,
  probeResult: {
    ok: true,
    state: 'ok',
    latencyMs: 42,
    detailVi: 'Kết nối Tingee thành công',
    detailEn: 'Tingee connection succeeded',
    meta: { accountLabel: 'Tingee Live' },
  } as Record<string, unknown>,
  connectError: null as unknown,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => ({
            queryKey: [...path, opts.input ?? null],
            queryFn: async () => {
              const joined = path.join('.');
              state.queries.push({ path: joined, input: opts.input ?? null });
              if (joined === 'org.get') return { orgId: ORG_ID, role: 'owner', name: 'Công ty Mẫu' };
              if (joined === 'paymentCollection.listIntents') return [...state.intents];
              if (joined === 'paymentCollection.listVas') return [...state.vas];
              if (joined === 'bankFeeds.connections') return [...state.connections];
              return [];
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: unknown) => {
              const joined = path.join('.');
              state.mutations.push({ path: joined, input });
              if (joined === 'bankFeeds.testTingee') return state.probeResult;
              if (joined === 'bankFeeds.connectTingee' && state.connectError) throw state.connectError;
              if (joined === 'bankFeeds.hookSet') return { key: 'rotated-hook-key-123456', created: false };
              return { ok: true };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED',
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { TingeeCollectionCard } = await import('../src/components/finance/tingee-collection-card.tsx');
const { InvoiceCollectionPanel, PartnerVirtualAccountCard } = await import('../src/components/finance/virtual-account-panel.tsx');

const sampleIntent = (overrides: Partial<PaymentCollectionIntentView> = {}): PaymentCollectionIntentView => ({
  id: '0195a1b2-c3d4-7000-8000-000000000010',
  provider: 'sandbox',
  referenceKind: 'invoice',
  referenceId: 'INV-2026-001',
  partyId: PARTY_ID,
  amount: '1500000.0000',
  currency: 'VND',
  status: 'pending',
  providerIntentId: 'sbx_link_abcdef0123456789',
  paymentUrl: 'https://sandbox.tingee.ludy.local/pay/abcdef0123456789',
  qrData: 'VIETQR|MB|99990123456789|1500000|VND|INV-2026-001',
  virtualAccountNumber: '99990123456789',
  bankCode: 'MB',
  description: 'Thanh toan hoa don INV-2026-001',
  expiresAt: '2026-12-20T00:00:00.000Z',
  paidAt: null,
  cancelledAt: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

const sampleVa = (overrides: Partial<VirtualAccountAssignmentView> = {}): VirtualAccountAssignmentView => ({
  id: '0195a1b2-c3d4-7000-8000-000000000020',
  provider: 'sandbox',
  scopeKind: 'partner',
  referenceId: PARTY_ID,
  partyId: PARTY_ID,
  accountNumber: '88881234567890',
  accountName: 'CONG TY AN KHANG',
  bankCode: 'MB',
  providerVaId: 'sbx_va_1234567890abcdef',
  expectedAmount: null,
  currency: 'VND',
  status: 'active',
  closedAt: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  ...overrides,
});

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function renderStatic(element: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('tingee-collection pure helpers (#9533)', () => {
  it('normalizes positive decimal strings with decimal.js precision and rejects zero/negative/invalid', () => {
    expect(normalizeCollectionAmount('1500000.0000')).toBe('1500000');
    expect(normalizeCollectionAmount('12500.50')).toBe('12500.5');
    expect(normalizeCollectionAmount('99.99')).toBe('99.99');
    expect(normalizeCollectionAmount('100.005')).toBeNull();
    expect(normalizeCollectionAmount('0')).toBeNull();
    expect(normalizeCollectionAmount('-100')).toBeNull();
    expect(normalizeCollectionAmount('abc')).toBeNull();
    expect(normalizeCollectionAmount('')).toBeNull();
  });

  it('builds deterministic sandbox https payment link, VietQR, and sanitized VA payloads', () => {
    const a = buildSandboxCollectionLinkPayload({
      referenceId: 'INV-001',
      amount: '2500000',
      bankCode: 'MB',
      now: new Date('2026-12-17T00:00:00.000Z'),
      nonce: 'fixed-nonce',
    });
    const b = buildSandboxCollectionLinkPayload({
      referenceId: 'INV-001',
      amount: '2500000',
      bankCode: 'MB',
      now: new Date('2026-12-17T00:00:00.000Z'),
      nonce: 'fixed-nonce',
    });
    const c = buildSandboxCollectionLinkPayload({
      referenceId: 'INV-001',
      amount: '2500000',
      bankCode: 'MB',
      now: new Date('2026-12-17T00:00:00.000Z'),
      nonce: 'other-nonce',
    });
    expect(a).toEqual(b);
    expect(a.providerIntentId).not.toBe(c.providerIntentId);
    expect(a.provider).toBe('sandbox');
    expect(a.paymentUrl.startsWith('https://sandbox.tingee.ludy.local/')).toBe(true);
    expect(a.qrData).toContain('VIETQR|MB|');
    expect(a.virtualAccountNumber.startsWith('9999')).toBe(true);

    expect(sanitizeBankAccountName('Công ty TNHH Điện tử Ánh Dương')).toBe('CONG TY TNHH DIEN TU ANH DUONG');
    const va = buildSandboxVirtualAccountPayload({
      scopeKind: 'partner',
      referenceId: PARTY_ID,
      accountName: 'Công ty An Khang',
      bankCode: 'VCB',
    });
    expect(va.provider).toBe('sandbox');
    expect(va.accountNumber.startsWith('8888')).toBe(true);
    expect(va.accountName).toBe('CONG TY AN KHANG');
  });

  it('derives live tracking badges (pending, partial, paid, reconciled, cancelled, expired) with decimal.js', () => {
    expect(deriveCollectionTrackingSummary([], '1000000').badge).toBeNull();
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'pending', amount: '1000000' })], '1000000').badge).toBe('pending');
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'paid', amount: '400000' })], '1000000').badge).toBe('partial');
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'paid', amount: '1000000' })], '1000000').badge).toBe('paid');
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'paid', amount: '1000000' })], '1000000', true).badge).toBe('reconciled');
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'expired', amount: '1000000' })], '1000000').badge).toBe('expired');
    expect(deriveCollectionTrackingSummary([sampleIntent({ status: 'cancelled', amount: '1000000' })], '1000000').badge).toBe('cancelled');
  });

  it('builds org-scoped webhook URLs and deterministic reminder snippets in VI and EN', () => {
    expect(collectionWebhookUrl('https://api.ludy.vn/', 'tingee', ORG_ID)).toBe(
      `https://api.ludy.vn/api/payment-collection/tingee/webhook/${ORG_ID}`,
    );
    expect(findActiveVirtualAccount([sampleVa({ status: 'closed' }), sampleVa({ status: 'active' })], 'partner', PARTY_ID)?.accountNumber).toBe(
      '88881234567890',
    );
    const sandboxSnippet = buildReminderCollectionSnippet({
      locale: 'vi',
      paymentUrl: 'https://sandbox.tingee.ludy.local/pay/abc',
      paymentProvider: 'sandbox',
      va: sampleVa({ provider: 'sandbox' }),
    });
    expect(sandboxSnippet).toBe('');

    const viSnippet = buildReminderCollectionSnippet({
      locale: 'vi',
      paymentUrl: 'https://pay.tingee.vn/pay/abc',
      paymentProvider: 'tingee',
      va: sampleVa({ provider: 'tingee' }),
    });
    expect(viSnippet).toContain('https://pay.tingee.vn/pay/abc');
    expect(viSnippet).toContain('88881234567890');
    const enSnippet = buildReminderCollectionSnippet({
      locale: 'en',
      paymentUrl: 'https://pay.tingee.vn/pay/abc',
      paymentProvider: 'tingee',
      va: sampleVa({ provider: 'tingee' }),
    });
    expect(enSnippet).toContain('Quick payment link');
    expect(enSnippet).toContain('88881234567890');
  });
});

describe('TingeeCollectionCard, InvoiceCollectionPanel, and PartnerVirtualAccountCard (#9533)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.intents = [];
    state.vas = [];
    state.connections = [];
    state.mutations = [];
    state.queries = [];
    state.connectError = null;
    setActiveLocale('vi');
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it('renders TingeeCollectionCard in VI and EN with collection-only guidance, 44px targets, and zero chatbot buttons', () => {
    state.qc.setQueryData(['org', 'get', null], { orgId: ORG_ID, role: 'owner', name: 'Công ty Mẫu' });
    state.qc.setQueryData(['paymentCollection', 'listIntents', { limit: 100 }], [sampleIntent({ status: 'pending' }), sampleIntent({ id: 'i2', status: 'paid' })]);
    state.qc.setQueryData(['paymentCollection', 'listVas', { status: 'active', limit: 100 }], [sampleVa()]);
    state.qc.setQueryData(['bankFeeds', 'connections', null], []);

    const viHtml = renderStatic(<TingeeCollectionCard role="owner" tingeeOffered />, 'vi');
    expect(viHtml).toContain(viMessages.tingeeCollection.settings.title.replaceAll('&', '&amp;'));
    expect(viHtml).toContain(viMessages.tingeeCollection.settings.guideTitle);
    expect(viHtml).toContain(viMessages.tingeeCollection.settings.probeButton);
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('motion-reduce:transition-none');
    expect(viHtml).toContain('@container/tingee-settings');
    expect(viHtml).not.toContain(`/api/payment-collection/tingee/webhook/${ORG_ID}`);
    expect(viHtml).not.toContain('Hỏi Ly');

    // When a live bank_tingee connection is active, the owner sees the per-connection hookKey webhook section
    // (never leaking orgId or /sandbox/webhook/).
    state.qc.setQueryData(['bankFeeds', 'connections', null], [
      { id: '0195a1b2-c3d4-7000-8000-000000000099', provider: 'bank_tingee', displayName: 'Tingee Live', status: 'active' },
    ]);
    const connectedHtml = renderStatic(<TingeeCollectionCard role="owner" tingeeOffered />, 'vi');
    expect(connectedHtml).toContain('data-testid="tingee-webhook-section"');
    expect(connectedHtml).not.toContain(`/api/payment-collection/tingee/webhook/${ORG_ID}`);
    expect(connectedHtml).not.toContain(`/api/payment-collection/sandbox/webhook/${ORG_ID}`);

    const enHtml = renderStatic(<TingeeCollectionCard role="owner" tingeeOffered />, 'en');
    expect(enHtml).toContain(en.tingeeCollection.settings.title.replaceAll('&', '&amp;'));
    expect(enHtml).toContain(en.tingeeCollection.settings.probeButton);
    expect(enHtml).toContain('data-testid="tingee-webhook-section"');
    expect(enHtml).not.toContain('Ask Ly');

    const viewerHtml = renderStatic(<TingeeCollectionCard role="viewer" tingeeOffered />, 'vi');
    expect(viewerHtml).toContain(viMessages.tingeeCollection.settings.readOnlyNotice);
    expect(viewerHtml).not.toContain('data-testid="tingee-collection-form"');
    expect(viewerHtml).not.toContain('data-testid="tingee-webhook-section"');

    const memberHtml = renderStatic(<TingeeCollectionCard role="member" tingeeOffered />, 'vi');
    expect(memberHtml).not.toContain('data-testid="tingee-webhook-section"');
  });

  it('renders InvoiceCollectionPanel with native Popover API, VietQR SVG, live badge, and creates sandbox link/VA on click', async () => {
    state.intents = [sampleIntent()];
    state.vas = [];
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    const appendedSnippets: string[] = [];

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <InvoiceCollectionPanel
              referenceId="INV-2026-001"
              referenceLabel="INV-2026-001"
              partyId={PARTY_ID}
              buyerName="Công ty An Khang"
              amount="1500000"
              canEdit
              sandboxEnabled
              preloadedIntents={[sampleIntent({ provider: 'tingee', paymentUrl: 'https://pay.tingee.vn/pay/abcdef0123456789' })]}
              onAppendReminderSnippet={(snippet) => {
                appendedSnippets.push(snippet);
                return true;
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const popover = container.querySelector('[data-testid="invoice-collection-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('popover')).toBe('auto');
    expect(popover?.getAttribute('class')).toContain('ludy-top-layer');

    const badge = container.querySelector('[data-testid="invoice-row-collection-badge"]');
    expect(badge?.textContent).toBe(viMessages.tingeeCollection.status.pending);

    const qr = container.querySelector('[data-testid="invoice-tingee-qr"]');
    expect(qr).not.toBeNull();

    const createBtn = container.querySelector('[data-testid="invoice-create-tingee-link"]');
    expect(createBtn).not.toBeNull();
    await act(async () => {
      clickNode(createBtn!);
    });
    const createCall = state.mutations.find((m) => m.path === 'paymentCollection.createIntent');
    expect(createCall).toBeDefined();
    const createInput = createCall?.input as Record<string, unknown> | undefined;
    expect(createInput?.amount).toBe('1500000');
    expect(String(createInput?.paymentUrl)).toMatch(/^https:\/\//);

    const assignVaBtn = container.querySelector('[data-testid="invoice-assign-va"]');
    expect(assignVaBtn).not.toBeNull();
    await act(async () => {
      clickNode(assignVaBtn!);
    });
    const vaCall = state.mutations.find((m) => m.path === 'paymentCollection.assignVa');
    expect(vaCall).toBeDefined();
    expect((vaCall?.input as Record<string, unknown> | undefined)?.scopeKind).toBe('invoice');

    const appendBtn = container.querySelector('[data-testid="invoice-append-reminder-snippet"]');
    expect(appendBtn).not.toBeNull();
    await act(async () => {
      clickNode(appendBtn!);
    });
    expect(appendedSnippets).toHaveLength(1);
    expect(appendedSnippets[0]).toContain('https://pay.tingee.vn/pay/abcdef0123456789');

    await act(async () => {
      root.unmount();
    });
  });

  it('assigns and closes per-partner Virtual Accounts in PartnerVirtualAccountCard', async () => {
    state.vas = [];
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <PartnerVirtualAccountCard partyId={PARTY_ID} partyName="Công ty An Khang" canEdit sandboxEnabled />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const assignBtn = container.querySelector('[data-testid="partner-va-assign-button"]');
    expect(assignBtn).not.toBeNull();
    await act(async () => {
      clickNode(assignBtn!);
    });
    const assignCall = state.mutations.find((m) => m.path === 'paymentCollection.assignVa');
    expect(assignCall).toBeDefined();
    const assignInput = assignCall?.input as Record<string, unknown> | undefined;
    expect(assignInput?.scopeKind).toBe('partner');
    expect(assignInput?.accountName).toBe('CONG TY AN KHANG');

    // Now render with an active VA and verify close action
    state.vas = [sampleVa()];
    state.qc.clear();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <PartnerVirtualAccountCard partyId={PARTY_ID} partyName="Công ty An Khang" canEdit sandboxEnabled />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const closeBtn = container.querySelector('[data-testid="partner-va-close-button"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      clickNode(closeBtn!);
    });
    const closeCall = state.mutations.find((m) => m.path === 'paymentCollection.closeVa');
    expect(closeCall).toBeDefined();
    expect((closeCall?.input as Record<string, unknown> | undefined)?.vaAssignmentId).toBe(sampleVa().id);

    await act(async () => {
      root.unmount();
    });
  });

  it('syncs popover opened/aria-expanded, focus return, fallback visibility, and skips redundant listIntents when preloaded (#9670)', async () => {
    state.intents = [];
    state.vas = [];
    domHarness.installScopedDom();
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <InvoiceCollectionPanel
              referenceId="INV-2026-002"
              referenceLabel="INV-2026-002"
              partyId={PARTY_ID}
              buyerName="Công ty An Khang"
              amount="1500000"
              canEdit
              sandboxEnabled
              preloadedIntents={[sampleIntent({ referenceId: 'INV-2026-002', provider: 'tingee', paymentUrl: 'https://pay.tingee.vn/pay/preloaded' })]}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = container.querySelector('[data-testid="invoice-collection-trigger"]')!;
    const popover = container.querySelector('[data-testid="invoice-collection-popover"]')!;
    const closeBtn = container.querySelector('[data-testid="invoice-collection-close"]')!;

    // Closed initially: aria-expanded="false", fallback hidden, zero background queries.
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(popover.getAttribute('class')).toContain('hidden');
    expect(popover.getAttribute('class')).not.toContain('opacity-100');
    expect(state.queries).toHaveLength(0);

    // Open in non-Popover fallback mode: visible with fixed + opacity-100, focus moves inside,
    // listVas fetches once, listIntents is skipped because preloadedIntents already covers the row.
    await act(async () => {
      clickNode(trigger);
      await Promise.resolve();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(popover.getAttribute('class')).not.toContain('hidden');
    expect(popover.getAttribute('class')).toContain('fixed');
    expect(popover.getAttribute('class')).toContain('opacity-100');
    expect(document.activeElement).toBe(closeBtn as unknown as Element);
    expect(state.queries.filter((q) => q.path === 'paymentCollection.listIntents')).toHaveLength(0);
    expect(state.queries.filter((q) => q.path === 'paymentCollection.listVas')).toHaveLength(1);

    // Preloaded intent remains intact and CopyField uses localized Vietnamese label.
    expect(container.querySelector('[data-testid="invoice-active-intent"]')?.textContent).toContain(viMessages.tingeeCollection.copy);

    // Escape closes popover, restores hidden class, and returns focus to trigger.
    await act(async () => {
      popover.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(popover.getAttribute('class')).toContain('hidden');
    expect(document.activeElement).toBe(trigger as unknown as Element);

    // Native Popover toggle event (open then light-dismiss close) keeps state and focus synced.
    await act(async () => {
      popover.dispatchEvent({ type: 'toggle', newState: 'open', bubbles: false, cancelable: false });
      await Promise.resolve();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(closeBtn as unknown as Element);

    await act(async () => {
      popover.dispatchEvent({ type: 'toggle', newState: 'closed', bubbles: false, cancelable: false });
      await Promise.resolve();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger as unknown as Element);

    await act(async () => {
      root.unmount();
    });
  });

  it('hides dead triggers and sandbox-only empty instructions when allowSandbox is false (#9670)', () => {
    // Non-inline InvoiceCollectionPanel with sandbox disabled and no intents renders nothing.
    const deadTriggerHtml = renderStatic(
      <InvoiceCollectionPanel
        referenceId="INV-2026-003"
        amount="1500000"
        canEdit
        sandboxEnabled={false}
        preloadedIntents={[]}
      />,
      'vi',
    );
    expect(deadTriggerHtml).toBe('');

    // Inline InvoiceCollectionPanel with sandbox disabled shows read-only empty hint without dead instructions.
    const inlineEmptyHtml = renderStatic(
      <InvoiceCollectionPanel
        inline
        referenceId="INV-2026-003"
        amount="0"
        canEdit
        sandboxEnabled={false}
        preloadedIntents={[]}
      />,
      'vi',
    );
    expect(inlineEmptyHtml).toContain(viMessages.tingeeCollection.invoice.emptyReadOnlyHint);
    expect(inlineEmptyHtml).not.toContain(viMessages.tingeeCollection.invoice.emptyHint);
    expect(inlineEmptyHtml).not.toContain(viMessages.tingeeCollection.invoice.zeroAmountHint);
    expect(inlineEmptyHtml).not.toContain('data-testid="invoice-create-tingee-link"');

    // PartnerVirtualAccountCard with sandbox disabled hides assign controls and dead instructions.
    const partnerEmptyHtml = renderStatic(
      <PartnerVirtualAccountCard partyId={PARTY_ID} partyName="Công ty An Khang" canEdit sandboxEnabled={false} />,
      'vi',
    );
    expect(partnerEmptyHtml).toContain(viMessages.tingeeCollection.partnerVa.noneReadOnlyHint);
    expect(partnerEmptyHtml).not.toContain(viMessages.tingeeCollection.partnerVa.noneHint);
    expect(partnerEmptyHtml).not.toContain('data-testid="partner-va-assign-button"');
  });
});
