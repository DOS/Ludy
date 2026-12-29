// SPDX-License-Identifier: AGPL-3.0-only
// Mounted tests of Dy's follow-up draft when the deal it was written for gets another customer (#13710): the old customer's
// text and email never stay on screen, a request still running for them never fills the card, and a plain refresh of the
// same deal keeps what the person typed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ChangeEvent, type ComponentProps } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DyDealFollowupDraftResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  draft: null as unknown as (input: { dealId: string; channel: string }) => Promise<unknown>,
  calls: 0,
  body: null as unknown as { value?: unknown; onChange?: ((event: never) => void) | undefined },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useLocaleSetting: () => ({ locale: 'vi', setLocale: vi.fn() }),
}));

vi.mock('../src/lib/api.ts', () => ({
  client: {
    crm: {
      dyCskh: {
        dealFollowupDraft: (input: { dealId: string; channel: string }) => {
          state.calls += 1;
          return state.draft(input);
        },
      },
    },
  },
  orpc: {
    chart: {
      get: { queryOptions: () => ({ queryKey: ['chart', 'get'], queryFn: async () => null }) },
      templates: { queryOptions: () => ({ queryKey: ['chart', 'templates'], queryFn: async () => [] }) },
    },
  },
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));

// The fake DOM has no typing: the stand-in hands the test the live props of the draft's text box.
vi.mock('@ludy/ui/components/textarea', () => ({
  Textarea: (props: ComponentProps<'textarea'>) => {
    state.body = props;
    return <textarea {...props} />;
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DyDealFollowupCard } = await import('../src/components/deal-dy-stale-followup.tsx');

const DEAL = '11111111-1111-4111-8111-111111111111';
const OLD_PARTY = '22222222-2222-4222-8222-222222222222';
const NEW_PARTY = '33333333-3333-4333-8333-333333333333';

const draftFor = (partyName: string, partyEmail: string): DyDealFollowupDraftResult => ({
  dealId: DEAL,
  dealTitle: 'Gói ERP 2027',
  partyName,
  partyEmail,
  amount: '15000000',
  currency: 'VND',
  idleDays: 10,
  thresholdDays: 5,
  channel: 'email',
  ai: 'used',
  tainted: true,
  eligible: true,
  blockedReason: null,
  subject: 'Trao đổi gói ERP',
  draft: `Chào ${partyName}, bên mình gửi lời nhắc.`,
  triage: null,
});

describe('Dy follow-up draft when the deal changes customer (#13710)', () => {
  const dom = createScopedDomHarness();
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    state.calls = 0;
    state.draft = () => Promise.resolve(draftFor('Minh Anh', 'old@example.com'));
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    queryClient.clear();
  });

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

  async function mountCard() {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const show = async (partyId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <DyDealFollowupCard dealId={DEAL} partyId={partyId} stageKind="open" canEdit />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await settle();
    };
    const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
    const generate = async () => {
      const button = byId('dy-deal-followup-generate');
      if (!button) throw new Error('the draft button is missing');
      await act(async () => {
        button.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await settle();
    };
    await show(OLD_PARTY);
    return { show, byId, generate };
  }

  it('drops the old customer\'s draft and email, and drafts again for the new one', async () => {
    const card = await mountCard();
    await card.generate();
    expect(card.byId('dy-deal-followup-mailto')?.getAttribute('href')).toContain('mailto:old@example.com');

    await card.show(NEW_PARTY);
    expect(card.byId('dy-deal-followup-card')).not.toBeNull();
    expect(card.byId('dy-deal-followup-editor')).toBeNull();
    expect(card.byId('dy-deal-followup-mailto')).toBeNull();

    state.draft = () => Promise.resolve(draftFor('Hoàng Long', 'new@example.com'));
    await card.generate();
    expect(card.byId('dy-deal-followup-mailto')?.getAttribute('href')).toContain('mailto:new@example.com');
    expect(state.body.value).toBe('Chào Hoàng Long, bên mình gửi lời nhắc.');
  });

  it('ignores a draft for the old customer that arrives after the change', async () => {
    let answer: (result: DyDealFollowupDraftResult) => void = () => undefined;
    state.draft = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const card = await mountCard();
    await card.generate();
    expect(state.calls).toBe(1);

    await card.show(NEW_PARTY);
    await act(async () => {
      answer(draftFor('Minh Anh', 'old@example.com'));
    });
    await settle();
    expect(card.byId('dy-deal-followup-editor')).toBeNull();
    expect(card.byId('dy-deal-followup-mailto')).toBeNull();
  });

  it('keeps the edited text when the same deal and customer refresh', async () => {
    const card = await mountCard();
    await card.generate();
    await act(async () => {
      state.body.onChange?.({ target: { value: 'Lời nhắc tôi đã sửa' } } as ChangeEvent<HTMLTextAreaElement> as never);
    });

    await card.show(OLD_PARTY);
    expect(card.byId('dy-deal-followup-editor')).not.toBeNull();
    expect(state.body.value).toBe('Lời nhắc tôi đã sửa');
  });
});
