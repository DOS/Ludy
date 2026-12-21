// SPDX-License-Identifier: AGPL-3.0-only
// Component, RBAC gate, one-time secret reveal, 24h rotation grace badge, 7-day circuit-breaker alert,
// delivery history table, MFA step-up prompt, and accessibility tests for EmailWebhooksView (#10370).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailWebhookDeliveryRecord, EmailWebhookRecord } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/auth.ts', () => ({
  auth: () => ({ mfa: { listFactors: () => Promise.reject(new Error('not fetched')) } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: () => Promise.reject(new Error('not called')),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'STEP_UP_REQUIRED'),
  };
});

const { EmailWebhooksView } = await import('../src/components/email-webhooks-card.tsx');

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"') || tag.includes('aria-hidden="true"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function makeEndpoint(overrides: Partial<EmailWebhookRecord> = {}): EmailWebhookRecord {
  return {
    id: '01950000-0000-7000-8000-000000000210',
    url: 'https://hooks.tenant.example/ludy-email',
    events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'],
    enabled: true,
    secretHint: 'whk_deadbeef',
    previousExpiresAt: '2029-12-21T00:00:00.000Z',
    consecutiveFailures: 0,
    failingSince: null,
    pausedReason: null,
    lastDeliveryAt: '2026-12-20T08:00:00.000Z',
    lastStatus: 'sent',
    createdBy: '01950000-0000-7000-8000-000000000001',
    createdAt: '2026-12-19T08:00:00.000Z',
    updatedAt: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<EmailWebhookDeliveryRecord> = {}): EmailWebhookDeliveryRecord {
  return {
    id: '01950000-0000-7000-8000-000000000220',
    endpointId: '01950000-0000-7000-8000-000000000210',
    messageId: '01950000-0000-7000-8000-000000000230',
    contactPointId: null,
    eventType: 'email.delivered',
    status: 'sent',
    attempts: 1,
    lastCode: 200,
    handedAt: '2026-12-20T08:00:00.000Z',
    sentAt: '2026-12-20T08:00:01.000Z',
    createdAt: '2026-12-20T08:00:00.000Z',
    payload: {
      eventId: '01950000-0000-7000-8000-000000000220',
      eventType: 'email.delivered',
      occurredAt: '2026-12-20T08:00:00.000Z',
      orgId: '01950000-0000-7000-8000-000000000002',
      status: 'delivered',
      messageId: '01950000-0000-7000-8000-000000000230',
    },
    replayedFromId: null,
    isReplay: false,
    hasActiveReplay: false,
    ...overrides,
  };
}

function renderWebhooks(
  locale: 'vi' | 'en',
  role: string | null,
  items: readonly EmailWebhookRecord[],
  opts?: {
    brokerAvailable?: boolean;
    deliveries?: readonly EmailWebhookDeliveryRecord[];
    selectedStatus?: 'queued' | 'sent' | 'failed' | 'dropped' | null;
    revealedSecret?: { webhookUrl: string; secret: string; hint: string } | null;
    stepUpAction?: 'create' | 'update' | 'rotate' | 'delete' | 'ping' | 'replay' | null;
  },
): string {
  const qc = new QueryClient();
  qc.setQueryData(['auth', 'factors'], {
    totp: [{ id: 'factor-1', factor_type: 'totp', status: 'verified' }],
    all: [],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <EmailWebhooksView
          role={role}
          list={{ items: [...items], brokerAvailable: opts?.brokerAvailable ?? true }}
          deliveries={opts?.deliveries ?? []}
          selectedEndpointId={null}
          selectedStatus={opts?.selectedStatus ?? null}
          revealedSecret={opts?.revealedSecret ?? null}
          stepUpAction={opts?.stepUpAction ?? null}
          onSelectStatus={() => {}}
          onReplay={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('EmailWebhooksView (Settings > Connections, #10370)', () => {
  it('renders create form, 4 events, grace badge, paused alert, one-time secret, deliveries table, and accessible labels for admins', () => {
    const secret = `whsec_${'a'.repeat(43)}`;
    const active = makeEndpoint();
    const paused = makeEndpoint({
      id: '01950000-0000-7000-8000-000000000211',
      url: 'https://hooks.failing.example/email',
      enabled: false,
      pausedReason: 'failing',
      consecutiveFailures: 18,
      previousExpiresAt: null,
    });

    for (const [locale, role] of [
      ['vi', 'owner'],
      ['en', 'admin'],
    ] as const) {
      const html = renderWebhooks(locale, role, [active, paused], {
        deliveries: [makeDelivery()],
        revealedSecret: { webhookUrl: active.url, secret, hint: active.secretHint },
      });
      expect(html).toContain('data-testid="email-webhooks-section"');
      expect(html).toContain('data-testid="email-webhooks-privacy-banner"');
      expect(html).toContain('data-testid="email-webhooks-secret-reveal"');
      expect(html).toContain(secret);
      expect(html).toContain('data-slot="copy-field"');
      expect(html).toContain('data-testid="email-webhooks-create-form"');
      expect(html).toContain('email-webhook-new-ev-email.delivered');
      expect(html).toContain('email-webhook-new-ev-email.bounced');
      expect(html).toContain('email-webhook-new-ev-email.complained');
      expect(html).toContain('email-webhook-new-ev-email.unsubscribed');
      expect(html).toContain(`data-testid="email-webhook-grace-${active.id}"`);
      expect(html).toContain(`data-testid="email-webhook-paused-alert-${paused.id}"`);
      expect(html).toContain('data-testid="email-webhook-deliveries-list"');
      expect(html).toContain('200');
      expect(html).toContain('min-h-11');
      expect(html).not.toContain('ludy.vn');
      expect(html).not.toContain('ludy.so');
      assertPairedLabels(html);
    }
  });

  it('hides controls, secret, endpoints, and deliveries from members and viewers', () => {
    for (const role of ['member', 'viewer', null] as const) {
      const secret = `whsec_${'b'.repeat(43)}`;
      const html = renderWebhooks('vi', role, [makeEndpoint()], {
        deliveries: [makeDelivery()],
        revealedSecret: { webhookUrl: 'https://hooks.tenant.example/ludy-email', secret, hint: 'whk_deadbeef' },
      });
      expect(html).toContain('data-testid="email-webhooks-readonly-notice"');
      expect(html).not.toContain('data-testid="email-webhooks-create-form"');
      expect(html).not.toContain('data-testid="email-webhooks-list"');
      expect(html).not.toContain('data-testid="email-webhook-deliveries-list"');
      expect(html).not.toContain(secret);
      expect(html).not.toContain('<input');
    }
  });

  it('renders StepUpPrompt on create/update/rotate/delete/ping/replay step-up and hides it otherwise', () => {
    const clean = renderWebhooks('en', 'owner', [], { stepUpAction: null });
    expect(clean).not.toContain('data-testid="email-webhooks-step-up"');

    for (const action of ['create', 'update', 'rotate', 'delete', 'ping', 'replay'] as const) {
      const prompted = renderWebhooks('en', 'owner', [], { stepUpAction: action });
      expect(prompted).toContain('data-testid="email-webhooks-step-up"');
    }
  });

  it('renders dead-letter status filter chips, inspect toggle, replayed badge, and endpoint-aware Replay actions (#10876)', () => {
    const activeEp = makeEndpoint({
      events: ['email.delivered', 'email.bounced', 'email.complained'],
    });
    const pausedEp = makeEndpoint({
      id: '01950000-0000-7000-8000-000000000211',
      url: 'https://hooks.paused.example/email',
      enabled: false,
      pausedReason: 'failing',
    });
    const failedActive = makeDelivery({
      id: '01950000-0000-7000-8000-000000000221',
      endpointId: activeEp.id,
      status: 'failed',
      attempts: 5,
      lastCode: 502,
    });
    const failedAlreadyReplayed = makeDelivery({
      id: '01950000-0000-7000-8000-000000000224',
      endpointId: activeEp.id,
      status: 'failed',
      attempts: 5,
      lastCode: 502,
      hasActiveReplay: true,
    });
    const failedUnsubscribed = makeDelivery({
      id: '01950000-0000-7000-8000-000000000226',
      endpointId: activeEp.id,
      eventType: 'email.unsubscribed',
      status: 'failed',
      attempts: 5,
      lastCode: 502,
    });
    const failedPaused = makeDelivery({
      id: '01950000-0000-7000-8000-000000000222',
      endpointId: pausedEp.id,
      status: 'failed',
      attempts: 5,
      lastCode: 503,
    });
    const replayedQueued = makeDelivery({
      id: '01950000-0000-7000-8000-000000000223',
      endpointId: activeEp.id,
      status: 'queued',
      attempts: 0,
      lastCode: null,
      replayedFromId: failedAlreadyReplayed.id,
      isReplay: true,
    });
    const replayedPrunedOrigin = makeDelivery({
      id: '01950000-0000-7000-8000-000000000225',
      endpointId: activeEp.id,
      status: 'sent',
      attempts: 1,
      lastCode: 200,
      replayedFromId: null,
      isReplay: true,
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWebhooks(locale, 'owner', [activeEp, pausedEp], {
        selectedStatus: 'failed',
        deliveries: [failedActive, failedAlreadyReplayed, failedUnsubscribed, failedPaused, replayedQueued, replayedPrunedOrigin],
      });
      expect(html).toContain('data-testid="email-webhook-delivery-status-filters"');
      for (const chip of ['all', 'failed', 'queued', 'sent', 'dropped']) {
        expect(html).toContain(`data-testid="email-webhook-status-filter-${chip}"`);
      }
      const failedChipTag = html.match(/<button[^>]+data-testid="email-webhook-status-filter-failed"[^>]*>/)?.[0] ?? '';
      expect(failedChipTag).toContain('aria-pressed="true"');

      // Inspect button on all deliveries + Replayed badge even after original row retention prune (isReplay=true, replayedFromId=null)
      expect(html).toContain(`data-testid="email-webhook-delivery-inspect-${failedActive.id}"`);
      expect(html).toContain(`data-testid="email-webhook-delivery-replayed-${replayedQueued.id}"`);
      expect(html).toContain(`data-testid="email-webhook-delivery-replayed-${replayedPrunedOrigin.id}"`);

      // Replay button only on failed rows; enabled on unreplayed active endpoint, disabled when pending replay exists or endpoint paused
      const activeReplayTag =
        html.match(new RegExp(`<button[^>]+data-testid="email-webhook-delivery-replay-${failedActive.id}"[^>]*>`))?.[0] ?? '';
      expect(activeReplayTag).not.toBe('');
      expect(activeReplayTag).not.toContain('disabled=""');

      const alreadyReplayedTag =
        html.match(
          new RegExp(`<button[^>]+data-testid="email-webhook-delivery-replay-${failedAlreadyReplayed.id}"[^>]*>`),
        )?.[0] ?? '';
      expect(alreadyReplayedTag).not.toBe('');
      expect(alreadyReplayedTag).toContain('disabled=""');

      const unsubscribedReplayTag =
        html.match(
          new RegExp(`<button[^>]+data-testid="email-webhook-delivery-replay-${failedUnsubscribed.id}"[^>]*>`),
        )?.[0] ?? '';
      expect(unsubscribedReplayTag).not.toBe('');
      expect(unsubscribedReplayTag).toContain('disabled=""');

      const pausedReplayTag =
        html.match(new RegExp(`<button[^>]+data-testid="email-webhook-delivery-replay-${failedPaused.id}"[^>]*>`))?.[0] ?? '';
      expect(pausedReplayTag).not.toBe('');
      expect(pausedReplayTag).toContain('disabled=""');

      expect(html).not.toContain(`data-testid="email-webhook-delivery-replay-${replayedQueued.id}"`);
    }
  });
});
