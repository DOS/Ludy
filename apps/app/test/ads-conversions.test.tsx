// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for AdsConversionsPanel and PartyConversionConsentCard (#13108):
//   - Creating a new destination enables the platform selector and switches cleanly to tiktok_events and google_offline
//   - Switching to google_offline disables the static access token field (local stub mode)
//   - Renders Uy operational digest heading with coworker name interpolation and zero "Hỏi Uy" / "Ask Uy" chat controls
//   - PartyConversionConsentCard clicks Grant and Revoke, invoking client.ads.conversionsPartyConsentSet
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdsConversionConsentView, AdsConversionHealthSummary } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  consentCalls: [] as Array<{ partyId: string; consentStatus: string; consentSource: string }>,
  consentData: null as AdsConversionConsentView | null,
}));

vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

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
            queryKey: opts.input === undefined ? path : [...path, opts.input],
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'ads.conversionsPartyConsentGet') return state.consentData;
              if (key === 'ads.conversionsDestinations') return [];
              if (key === 'ads.conversionsEvents') return [];
              return null;
            },
          });
        }
        if (prop === 'mutationOptions') return (opts: object = {}) => ({ mutationFn: async () => ({}), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      ads: {
        conversionsPartyConsentSet: async (input: {
          partyId: string;
          consentStatus: 'granted' | 'revoked';
          consentSource: string;
        }) => {
          state.consentCalls.push({
            partyId: input.partyId,
            consentStatus: input.consentStatus,
            consentSource: input.consentSource,
          });
          const nowIso = '2026-12-26T10:00:00.000Z';
          const next: AdsConversionConsentView = {
            partyId: input.partyId,
            consentStatus: input.consentStatus,
            consentSource: input.consentSource as AdsConversionConsentView['consentSource'],
            grantedAt: input.consentStatus === 'granted' ? nowIso : null,
            revokedAt: input.consentStatus === 'revoked' ? nowIso : null,
            updatedAt: nowIso,
          };
          state.consentData = next;
          return next;
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AdsConversionsPanel } = await import('../src/components/ads-conversions.tsx');
const { PartyConversionConsentCard } = await import('../src/components/party-conversion-consent-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const EMPTY_HEALTH: AdsConversionHealthSummary = {
  days: 30,
  totalDestinations: 0,
  activeDestinations: 0,
  totalEvents: 0,
  queuedEvents: 0,
  sentEvents: 0,
  failedEvents: 0,
  skippedNoConsentEvents: 0,
  deliveryRatePct: '0.0',
  emqScorePct: '0.0',
  emailCoveragePct: '0.0',
  phoneCoveragePct: '0.0',
  clickIdCoveragePct: '0.0',
  destinations: [],
  alerts: [],
};

describe('AdsConversionsPanel and PartyConversionConsentCard (#13108)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.consentCalls = [];
    state.consentData = null;
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    return container;
  }

  it('enables platform selection on destination creation, locks Google Offline to stub mode, and has zero coworker chat controls', async () => {
    state.qc.setQueryData(['ads', 'conversionsDestinations'], []);
    state.qc.setQueryData(['ads', 'conversionsHealth', { days: 30 }], EMPTY_HEALTH);
    state.qc.setQueryData(['ads', 'conversionsEvents', { limit: 30 }], []);

    const container = await mountNode(<AdsConversionsPanel canManage accounts={[]} />, 'vi');
    expect(container.textContent).toContain('Chẩn đoán chất lượng tín hiệu từ Uy');
    expect(container.textContent).not.toContain('Hỏi Uy');

    const addButton = container.querySelector('[data-testid="ads-conversions-add"]')!;
    await act(async () => {
      clickNode(addButton);
      await Promise.resolve();
    });

    const platformSelect = container.querySelector('[data-testid="ads-conversion-platform-select"]')!;
    expect(platformSelect.disabled).toBe(false);
    expect(platformSelect.value).toBe('meta_capi');

    await act(async () => {
      setSelectValue(platformSelect, 'tiktok_events');
      await Promise.resolve();
    });
    expect(platformSelect.value).toBe('tiktok_events');

    await act(async () => {
      setSelectValue(platformSelect, 'google_offline');
      await Promise.resolve();
    });
    expect(platformSelect.value).toBe('google_offline');
    const tokenInput = container.querySelector('[data-testid="ads-conversion-token-input"]')!;
    expect(tokenInput.disabled).toBe(true);
  });

  it('invokes client.ads.conversionsPartyConsentSet when clicking grant and revoke on PartyConversionConsentCard', async () => {
    const partyId = '00000000-0000-4000-8000-000000000108';
    state.consentData = {
      partyId,
      consentStatus: null,
      consentSource: null,
      grantedAt: null,
      revokedAt: null,
      updatedAt: null,
    };
    state.qc.setQueryData(['ads', 'conversionsPartyConsentGet', { partyId }], state.consentData);

    const container = await mountNode(<PartyConversionConsentCard partyId={partyId} canEdit />, 'en');
    const grantBtn = container.querySelector('[data-testid="ads-conversion-consent-grant"]')!;
    await act(async () => {
      clickNode(grantBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.consentCalls).toEqual([
      { partyId, consentStatus: 'granted', consentSource: 'crm_manual' },
    ]);

    state.qc.setQueryData(['ads', 'conversionsPartyConsentGet', { partyId }], state.consentData);
    await act(async () => {
      await Promise.resolve();
    });
    const revokeBtn = container.querySelector('[data-testid="ads-conversion-consent-revoke"]')!;
    await act(async () => {
      clickNode(revokeBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.consentCalls).toEqual([
      { partyId, consentStatus: 'granted', consentSource: 'crm_manual' },
      { partyId, consentStatus: 'revoked', consentSource: 'crm_manual' },
    ]);
  });

  it('polls conversionsEvents only while events are queued and invalidates summary queries on completion (#13167)', async () => {
    const baseEvent = {
      id: '00000000-0000-4000-8000-000000000901',
      destinationId: '00000000-0000-4000-8000-000000000902',
      destinationLabel: 'Meta Main',
      platform: 'meta_capi' as const,
      sourceType: 'test_event' as const,
      sourceId: '00000000-0000-4000-8000-000000000903',
      eventId: 'evt-1',
      eventName: 'Purchase' as const,
      eventTime: '2026-12-26T10:00:00.000Z',
      valueAmount: '100000.00',
      currency: 'VND',
      hasEmailHash: true,
      hasPhoneHash: true,
      hasClickId: false,
      clickIdKind: null,
      transportMode: 'stub' as const,
      attemptCount: 0,
      nextAttemptAt: '2026-12-26T10:00:00.000Z',
      sentAt: null,
      responseStatus: null,
      responseSummary: null,
      lastErrorCode: null,
      createdAt: '2026-12-26T10:00:00.000Z',
    };
    const eventsKey = ['ads', 'conversionsEvents', { limit: 30 }];
    state.qc.setQueryData(['ads', 'conversionsDestinations'], [
      {
        id: baseEvent.destinationId,
        adAccountId: null,
        platform: 'meta_capi',
        label: 'Meta Main',
        pixelOrDatasetId: '123456',
        conversionActionId: null,
        testMode: true,
        testEventCode: null,
        enabled: false,
        hasSecret: false,
        maskedTokenSuffix: null,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        consecutiveFailures: 0,
        lastSentAt: null,
        lastErrorCode: null,
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:00:00.000Z',
      },
    ]);
    state.qc.setQueryData(['ads', 'conversionsHealth', { days: 30 }], EMPTY_HEALTH);
    state.qc.setQueryData(eventsKey, [{ ...baseEvent, status: 'queued' }]);

    const invalidateSpy = vi.spyOn(state.qc, 'invalidateQueries');
    await mountNode(<AdsConversionsPanel canManage accounts={[]} />, 'vi');

    const cachedQuery = state.qc.getQueryCache().find({ queryKey: eventsKey });
    const observer = cachedQuery?.observers[0] as
      | { options: { refetchInterval?: (q: unknown) => number | false } }
      | undefined;
    expect(typeof observer?.options.refetchInterval).toBe('function');
    // Synthetic test events still poll even when the destination is paused.
    expect(observer?.options.refetchInterval?.(cachedQuery)).toBe(3_000);

    // Non-test queued events on a paused destination or far in backoff do NOT poll.
    await act(async () => {
      state.qc.setQueryData(eventsKey, [
        { ...baseEvent, sourceType: 'sales_order' as const, status: 'queued' as const },
      ]);
      await Promise.resolve();
    });
    expect(observer?.options.refetchInterval?.(cachedQuery)).toBe(false);

    await act(async () => {
      state.qc.setQueryData(eventsKey, [
        {
          ...baseEvent,
          status: 'queued' as const,
          nextAttemptAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
      ]);
      await Promise.resolve();
    });
    expect(observer?.options.refetchInterval?.(cachedQuery)).toBe(false);

    // Restore a due queued event, then transition to sent -> refreshes destinations/health (not advisor).
    await act(async () => {
      state.qc.setQueryData(eventsKey, [{ ...baseEvent, status: 'queued' as const }]);
      await Promise.resolve();
    });
    invalidateSpy.mockClear();

    await act(async () => {
      state.qc.setQueryData(eventsKey, [{ ...baseEvent, status: 'sent', sentAt: '2026-12-26T10:00:05.000Z' }]);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(observer?.options.refetchInterval?.(cachedQuery)).toBe(false);
    const invalidatedKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(invalidatedKeys).toContain(JSON.stringify(['ads', 'conversionsDestinations']));
    expect(invalidatedKeys).toContain(JSON.stringify(['ads', 'conversionsHealth']));
    expect(invalidatedKeys).not.toContain(JSON.stringify(['ads', 'conversionsAdvisor']));
    invalidateSpy.mockRestore();
  });
});
