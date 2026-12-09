// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line party rules in Settings (#5539): rendered via SSR and mounted DOM harness to verify empty and
// populated lists, manager-only remove controls, accessible labels, and pointer-coarse 44 px targets on remove/confirm/cancel.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankPartyRule } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  entityId: '00000000-0000-4000-8000-0000000000e1',
  hash: '',
  rules: [] as BankPartyRule[],
  removeCalls: [] as Array<{ id: string }>,
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return { ...actual, useLocation: () => ({ hash: state.hash }) };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: state.entityId, ready: true }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => ({
            queryKey: [...path, opts.input ?? null],
            queryFn: async () => [...state.rules],
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: object = {}) => ({
            mutationFn: async (input: { id: string }) => {
              state.removeCalls.push(input);
              return { id: input.id };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.qc, errorMessage: (e: Error) => e.message };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 enables event tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BankPartyRulesCard } = await import('../src/routes/bank-party-rules.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RULE: BankPartyRule = {
  id: '00000000-0000-4000-8000-0000000000a1',
  kind: 'text',
  accountMask: null,
  party: { partyId: '00000000-0000-4000-8000-0000000000p1', name: 'Công ty ABC' },
  confirmedBy: 'owner@example.test',
  confirmedAt: '2026-11-10T08:00:00.000Z',
  voucher: { voucherId: '00000000-0000-4000-8000-0000000000b1', code: 'BN00001' },
};

function renderSsr(rules: BankPartyRule[], locale: 'vi' | 'en', canManage: boolean): string {
  setActiveLocale(locale);
  state.qc.setQueryData(['bankPartyRules', 'list', { legalEntityId: state.entityId }], rules);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>
        <BankPartyRulesCard canManage={canManage} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('BankPartyRulesCard in Settings', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.hash = '';
    state.rules = [];
    state.removeCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountCard(canManage: boolean, locale: 'vi' | 'en' = 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <BankPartyRulesCard canManage={canManage} />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    return container;
  }

  it('renders a collapsed 44px summary in both locales', () => {
    const viHtml = renderSsr([], 'vi', true);
    expect(viHtml).toContain('data-testid="bank-party-rules-card"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Quy tắc khớp dòng sao kê đã học');
    expect(viHtml).toContain('aria-expanded="false"');
    expect(viHtml).not.toContain('data-open=""');

    state.qc.clear();
    const enHtml = renderSsr([], 'en', false);
    expect(enHtml).toContain('Learned bank line rules');
    expect(enHtml).toContain('aria-expanded="false"');
  });

  it('opens automatically when navigated to via #bank-party-rules and shows empty message', () => {
    state.hash = '#bank-party-rules';
    const viHtml = renderSsr([], 'vi', true);
    expect(viHtml).toContain('data-open=""');
    expect(viHtml).toContain('aria-expanded="true"');
    expect(viHtml).toContain('Chưa có quy tắc');

    state.qc.clear();
    const enHtml = renderSsr([], 'en', false);
    expect(enHtml).toContain('No rule yet');
  });

  it('renders manager-only remove controls with pointer-coarse:min-h-11 in SSR', () => {
    state.hash = '#bank-party-rules';
    const managerHtml = renderSsr([RULE], 'en', true);
    expect(managerHtml).toContain('Công ty ABC');
    expect(managerHtml).toContain('BN00001');
    expect(managerHtml).toContain('owner@example.test');
    expect(managerHtml).toContain('aria-label="Remove the rule matching Công ty ABC"');
    expect(managerHtml).toContain('pointer-coarse:min-h-11');

    state.qc.clear();
    const memberHtml = renderSsr([RULE], 'vi', false);
    expect(memberHtml).toContain('Công ty ABC');
    expect(memberHtml).not.toContain('aria-label="Xóa quy tắc khớp Công ty ABC"');
  });

  it('applies pointer-coarse:min-h-11 on remove, confirm, and cancel buttons across confirmation state', async () => {
    state.hash = '#bank-party-rules';
    state.rules = [RULE];
    const container = await mountCard(true, 'en');
    await waitUntil(() => container.querySelector('ul') !== null, 'rules list rendered');

    const removeBtn = container.querySelector('button[aria-label="Remove the rule matching Công ty ABC"]');
    expect(removeBtn).not.toBeNull();
    expect(removeBtn!.className).toContain('pointer-coarse:min-h-11');

    await act(async () => {
      clickNode(removeBtn!);
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    const buttons = alert!.querySelectorAll('button');
    expect(buttons).toHaveLength(2);
    const confirmBtn = buttons[0]!;
    const cancelBtn = buttons[1]!;
    expect(confirmBtn.textContent).toBe(en.bankRules.confirm);
    expect(confirmBtn.className).toContain('pointer-coarse:min-h-11');
    expect(cancelBtn.textContent).toBe(en.common.cancel);
    expect(cancelBtn.className).toContain('pointer-coarse:min-h-11');

    await act(async () => {
      clickNode(cancelBtn);
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Remove the rule matching Công ty ABC"]')?.className).toContain('pointer-coarse:min-h-11');

    const reopenBtn = container.querySelector('button[aria-label="Remove the rule matching Công ty ABC"]')!;
    await act(async () => {
      clickNode(reopenBtn);
    });
    const confirmAgainBtn = container.querySelector('[role="alert"]')!.querySelectorAll('button')[0]!;
    await act(async () => {
      clickNode(confirmAgainBtn);
      await flushAsync();
    });
    await waitUntil(() => state.removeCalls.length === 1, 'remove mutation fired');
    expect(state.removeCalls).toEqual([{ id: RULE.id }]);
  });

  it('renders masked account on new account rules and falls back for legacy null-mask and text rules (#6432)', () => {
    state.hash = '#bank-party-rules';
    const accountWithMask: BankPartyRule = {
      ...RULE,
      id: '00000000-0000-4000-8000-0000000000a2',
      kind: 'account',
      accountMask: '********4455',
    };
    const legacyAccount: BankPartyRule = {
      ...RULE,
      id: '00000000-0000-4000-8000-0000000000a3',
      kind: 'account',
      accountMask: null,
    };

    const viHtml = renderSsr([accountWithMask, legacyAccount, RULE], 'vi', false);
    expect(viHtml).toContain('Số tài khoản đối tác ********4455 khớp với Công ty ABC');
    expect(viHtml).toContain('Số tài khoản đối tác như lần trước thì khớp với Công ty ABC');
    expect(viHtml).toContain('Nội dung chuyển khoản như lần trước thì khớp với Công ty ABC');
    expect(viHtml).toContain('tabular-nums');

    state.qc.clear();
    const enHtml = renderSsr([accountWithMask, legacyAccount, RULE], 'en', false);
    expect(enHtml).toContain('Counterparty account ********4455 matches Công ty ABC');
    expect(enHtml).toContain('The same counterparty account number as before matches Công ty ABC');
    expect(enHtml).toContain('A transfer text like the earlier one matches Công ty ABC');
  });
});
