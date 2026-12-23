// SPDX-License-Identifier: AGPL-3.0-only
// Snippet builder, SSR WCAG 2.2 AA accessibility, pure-React safe preview, safe test-send,
// and webhook ping + MFA step-up interactive tests for EmailApiPlaygroundCard (#10764).
import { createHmac } from 'node:crypto';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EmailApiPlaygroundPreviewResult,
  EmailApiPlaygroundTestSendResult,
  EmailSenderDomain,
  EmailTemplateSummary,
  EmailWebhookDeliveryRecord,
  EmailWebhookRecord,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildEmailApiCurlSnippet,
  buildEmailApiDiscoveryCurlSnippet,
  buildEmailApiTypeScriptSnippet,
  buildPlaygroundSendPayload,
  buildWebhookHmacVerifySnippet,
  extractPlaygroundVariables,
} from '../src/lib/email-api-snippets.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onMutation: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-session-token',
  auth: () => ({ mfa: { listFactors: () => Promise.reject(new Error('not fetched')) } }),
  authErrorText: (e: unknown) => String(e),
  authFailure: (e: unknown) => e,
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
  verifySecondFactor: () => Promise.reject(new Error('not called')),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => (client.onQuery ? client.onQuery(path, options?.input) : Promise.reject(new Error('not fetched'))),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: {
            onSuccess?: (data: unknown) => void;
            onError?: (err: unknown) => void;
          }) => ({
            ...options,
            mutationFn: (input: unknown) => (client.onMutation ? client.onMutation(path, input) : Promise.resolve({})),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'STEP_UP_REQUIRED'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EmailApiPlaygroundCard } = await import('../src/components/email-api-playground-card.tsx');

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

function makeTemplate(overrides: Partial<EmailTemplateSummary> = {}): EmailTemplateSummary {
  return {
    id: '01950000-0000-7000-8000-000000000301',
    kind: 'transactional',
    slot: null,
    apiSlug: 'order_receipt',
    locale: 'vi',
    name: 'Order receipt',
    subject: 'Order {{order_id}} confirmed for {{customer_name}}',
    preheader: 'Total {{amount}}',
    blocks: [
      { type: 'heading', level: 2, text: 'Hello {{customer_name}}' },
      { type: 'text', text: 'Your order {{order_id}} is confirmed.' },
      { type: 'button', label: 'View order', url: '{{receipt_url}}' },
    ],
    publishedVersion: 2,
    archivedAt: null,
    aiDrafted: false,
    createdAt: '2026-12-20T01:00:00.000Z',
    updatedAt: '2026-12-20T02:00:00.000Z',
    lintIssues: [],
    ...overrides,
  };
}

function makeDomain(overrides: Partial<EmailSenderDomain> = {}): EmailSenderDomain {
  return {
    id: '01950000-0000-7000-8000-000000000401',
    domain: 'mail.acme.example',
    status: 'verified',
    isDefault: false,
    dmarcPolicy: 'none',
    records: [],
    checkError: null,
    heldElsewhere: false,
    marketingReady: true,
    verifiedAt: '2026-12-19T10:00:00.000Z',
    failingSince: null,
    checkedAt: '2026-12-20T01:00:00.000Z',
    createdAt: '2026-12-19T09:00:00.000Z',
    ...overrides,
  };
}

function makeWebhook(overrides: Partial<EmailWebhookRecord> = {}): EmailWebhookRecord {
  return {
    id: '01950000-0000-7000-8000-000000000501',
    url: 'https://hooks.acme.example/ludy-email',
    events: ['email.delivered', 'email.bounced'],
    enabled: true,
    secretHint: 'whk_deadbeef',
    previousExpiresAt: null,
    consecutiveFailures: 0,
    pausedReason: null,
    failingSince: null,
    lastDeliveryAt: '2026-12-20T01:30:00.000Z',
    lastStatus: null,
    createdBy: null,
    createdAt: '2026-12-19T09:00:00.000Z',
    updatedAt: '2026-12-20T01:30:00.000Z',
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<EmailWebhookDeliveryRecord> = {}): EmailWebhookDeliveryRecord {
  return {
    id: '01950000-0000-7000-8000-000000000601',
    endpointId: '01950000-0000-7000-8000-000000000501',
    messageId: null,
    contactPointId: null,
    eventType: 'ping',
    status: 'sent',
    attempts: 1,
    lastCode: 200,
    handedAt: '2026-12-20T01:30:01.000Z',
    sentAt: '2026-12-20T01:30:02.000Z',
    createdAt: '2026-12-20T01:30:00.000Z',
    payload: null,
    replayedFromId: null,
    isReplay: false,
    hasActiveReplay: false,
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <I18nProvider>
        <QueryClientProvider client={client.current}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            {node}
          </IntlProvider>
        </QueryClientProvider>
      </I18nProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

afterEach(() => {
  client.onQuery = null;
  client.onMutation = null;
  client.current.clear();
});

describe('email-api-snippets helpers (#10764)', () => {
  it('extracts deduplicated template variables in encounter order', () => {
    const vars = extractPlaygroundVariables(makeTemplate());
    expect(vars).toEqual(['order_id', 'customer_name', 'amount', 'receipt_url']);
  });

  it('generates runtime-origin curl, TypeScript, discovery, and HMAC snippets with placeholder secrets only', () => {
    const payload = buildPlaygroundSendPayload({
      mode: 'template',
      to: 'owner@acme.example',
      templateSlug: 'order_receipt',
      variables: { order_id: 'ORD-42', customer_name: 'An' },
      fromLocalPart: 'orders',
    });

    const origin = 'https://selfhost.acme.example:8443';
    const curl = buildEmailApiCurlSnippet({ origin, payload });
    const ts = buildEmailApiTypeScriptSnippet({ origin, payload });
    const discovery = buildEmailApiDiscoveryCurlSnippet(origin);
    const hmac = buildWebhookHmacVerifySnippet();

    expect(curl).toContain('https://selfhost.acme.example:8443/api/v1/email/send');
    expect(curl).toContain('Authorization: Bearer $LUDY_API_KEY');
    expect(curl).toContain('"templateSlug": "order_receipt"');
    expect(curl).not.toMatch(/ludy\.(vn|so)/i);
    expect(curl).not.toContain('ludy_ak_');

    expect(ts).toContain('https://selfhost.acme.example:8443/api/v1/email/send');
    expect(ts).toContain('process.env.LUDY_API_KEY');
    expect(ts).not.toMatch(/ludy\.(vn|so)/i);
    expect(ts).not.toContain('ludy_ak_');

    expect(discovery).toContain('/api/v1/email/templates');
    expect(discovery).toContain('/api/v1/email/domains');
    expect(discovery).toContain('$LUDY_API_KEY');
    expect(discovery).not.toMatch(/ludy\.(vn|so)/i);

    expect(hmac).toContain('process.env.LUDY_EMAIL_WEBHOOK_SECRET');
    expect(hmac).toContain('timingSafeEqual');
    expect(hmac).toContain('ludy-timestamp');
    expect(hmac).toContain('ludy-signature');
    expect(hmac).not.toContain('whsec_');
  });
});

describe('EmailApiPlaygroundCard (#10764)', () => {
  it('renders template builder, auto-generated variable inputs, verified domain badge, webhook table, and WCAG 2.2 AA semantics in VI and EN', () => {
    const tpl = makeTemplate();
    const draftTpl = makeTemplate({
      id: '01950000-0000-7000-8000-000000000302',
      apiSlug: 'draft_only',
      publishedVersion: null,
    });
    const endpoint = makeWebhook();
    const delivery = makeDelivery();

    // Published version 2 differs from any unpublished draft edit: Playground must extract variables
    // from the published snapshot (order_id, customer_name, amount, receipt_url), not unpublished draft keys.
    const tplWithDraftEdit = makeTemplate({
      subject: 'Draft edit {{draft_only_var}}',
      preheader: '',
      blocks: [{ type: 'text', text: 'Draft body {{draft_only_var}}' }],
    });
    client.current.setQueryData(['email', 'templates'], { templates: [tplWithDraftEdit, draftTpl], builtins: [] });
    client.current.setQueryData(['email', 'template', { id: tpl.id }], {
      template: tplWithDraftEdit,
      versions: [
        {
          id: '01950000-0000-7000-8000-000000000399',
          templateId: tpl.id,
          version: 2,
          subject: tpl.subject,
          preheader: tpl.preheader,
          blocks: tpl.blocks,
          textBody: 'Published body',
          contentSha256: 'a'.repeat(64),
          publishedBy: '01950000-0000-7000-8000-000000000001',
          publishedAt: '2026-12-20T01:30:00.000Z',
        },
      ],
      allowedFields: [],
    });
    const olderVerified = makeDomain({
      id: '01950000-0000-7000-8000-000000000400',
      domain: 'older.acme.example',
      verifiedAt: '2026-12-18T10:00:00.000Z',
      createdAt: '2026-12-18T09:00:00.000Z',
    });
    const newerVerified = makeDomain({
      id: '01950000-0000-7000-8000-000000000401',
      domain: 'mail.acme.example',
      verifiedAt: '2026-12-19T10:00:00.000Z',
      createdAt: '2026-12-19T09:00:00.000Z',
    });
    client.current.setQueryData(['email', 'domains'], { domains: [olderVerified, newerVerified] });
    client.current.setQueryData(['email', 'webhooks', 'list', {}], { items: [endpoint], brokerAvailable: true });
    client.current.setQueryData(['email', 'webhooks', 'deliveries', { endpointId: endpoint.id, limit: 10 }], {
      items: [delivery],
    });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <EmailApiPlaygroundCard orgSlug="acme" apiOrigin="https://selfhost.acme.example" />,
      );
      expect(html).toContain('data-testid="email-api-playground-card"');
      expect(html).toContain('data-testid="email-api-webhook-test-card"');
      // Newest verified domain wins (matching server verified_at DESC ordering).
      expect(html).toContain('mail.acme.example');
      expect(html).not.toContain('older.acme.example');
      expect(html).toContain('order_receipt');
      // Unpublished draft template is excluded from API template selector.
      expect(html).not.toContain('draft_only');

      // Auto-generated variable inputs match extracted placeholders from the published snapshot (not draft edits).
      for (const key of ['order_id', 'customer_name', 'amount', 'receipt_url']) {
        expect(html).toContain(`data-testid="email-api-playground-var-${key}"`);
      }
      expect(html).not.toContain('data-testid="email-api-playground-var-draft_only_var"');

      // Runtime-origin snippets with zero hardcoded deployment domains and zero coworker chat UI.
      expect(html).toContain('https://selfhost.acme.example/api/v1/email/send');
      expect(html).toContain('https://selfhost.acme.example/api/email/openapi.json');
      expect(html).toContain('data-testid="email-api-playground-snippet-python"');
      expect(html).toContain('data-testid="email-api-webhook-hmac-python"');
      expect(html).toContain('$LUDY_API_KEY');
      expect(html).not.toMatch(/ludy\.(vn|so)/i);
      expect(html).not.toContain('Hỏi Ly');
      expect(html).not.toContain('Hỏi Uy');
      expect(html).not.toContain('Ask Ly');
      expect(html).not.toContain('Ask Uy');

      // Settings deep links & webhook deliveries table.
      expect(html).toContain('href="/acme/settings/connections#org-api-keys"');
      expect(html).toContain('href="/acme/settings/connections#email-webhooks"');
      expect(html).toContain('https://hooks.acme.example/ludy-email');
      expect(html).toContain('200');

      // WCAG 2.2 AA: paired labels on every input/select/textarea, table caption, scope="col", >= 44px touch targets.
      assertPairedLabels(html);
      expect(html).toMatch(/<caption[^>]*class="[^"]*\bsr-only\b[^"]*"/);
      expect(html).toContain('scope="col"');
      expect(html).toContain('min-h-11');
    }
  });

  it('supports previewing in pure-React safe preview, safe test-send, and webhook ping with StepUpPrompt replay interactively', async () => {
    const domHarness = createScopedDomHarness();
    const recordedQueries: Array<{ path: string[]; input: unknown }> = [];
    const recordedMutations: Array<{ path: string[]; input: unknown }> = [];
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    let pingAttempts = 0;

    const endpoint = makeWebhook();
    const previewResult: EmailApiPlaygroundPreviewResult = {
      mode: 'inline',
      templateId: null,
      templateSlug: null,
      templateVersion: null,
      locale: 'en',
      fromAddress: 'orders@mail.acme.example',
      fromName: 'Acme Orders',
      replyTo: null,
      verifiedDomain: 'mail.acme.example',
      requireVerifiedDomain: true,
      callerEmail: 'owner@acme.example',
      subject: 'Order #99 confirmed',
      preheader: '',
      html: '<!doctype html><html><head><title>Preview</title></head><body><p>Hello from test</p></body></html>',
      text: 'Hello from test',
      renderedBlocks: [{ type: 'text', text: 'Hello from test' }],
      variables: [],
      lintIssues: [],
      hasBlockingErrors: false,
      aiDrafted: false,
      blockRemoteImages: false,
    };
    const testSendResult: EmailApiPlaygroundTestSendResult = {
      messageId: '01950000-0000-7000-8000-000000000701',
      status: 'queued',
      suppressed: false,
      toAddress: 'owner@acme.example',
      fromAddress: 'orders@mail.acme.example',
      subject: 'Order #99 confirmed',
      queuedAt: '2026-12-20T03:00:00.000Z',
    };

    try {
      client.onQuery = async (path, input) => {
        recordedQueries.push({ path, input });
        const key = path.join('.');
        if (key === 'email.templates') return { templates: [], builtins: [] };
        if (key === 'email.template') return { template: makeTemplate(), versions: [], allowedFields: [] };
        if (key === 'email.domains') return { domains: [makeDomain()] };
        if (key === 'email.webhooks.list') return { items: [endpoint], brokerAvailable: true };
        if (key === 'email.webhooks.deliveries') return { items: [makeDelivery()] };
        if (key === 'email.apiPlaygroundPreview') return previewResult;
        return {};
      };
      client.onMutation = async (path, input) => {
        recordedMutations.push({ path, input });
        const key = path.join('.');
        if (key === 'email.apiPlaygroundTestSend') {
          return testSendResult;
        }
        if (key === 'email.webhooks.ping') {
          pingAttempts += 1;
          if (pingAttempts === 1) {
            const err = Object.assign(new Error('MFA required'), { code: 'STEP_UP_REQUIRED' });
            throw err;
          }
          return { deliveryId: '01950000-0000-7000-8000-000000000702' };
        }
        return {};
      };

      const body = domHarness.installScopedDom();
      (globalThis.document as unknown as Record<string, unknown>).oninput = null;
      (globalThis.document as unknown as Record<string, unknown>).onchange = null;
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('en');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <EmailApiPlaygroundCard orgSlug="acme" apiOrigin="https://selfhost.acme.example" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      // Switch to inline mode and fill subject + text.
      const inlineBtn = container.querySelector('[data-testid="email-api-playground-mode-inline"]')!;
      await act(async () => {
        inlineBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      const subjectInput = container.querySelector('[data-testid="email-api-playground-subject"]')!;
      const textInput = container.querySelector('[data-testid="email-api-playground-text"]')!;
      await act(async () => {
        valueSetter.call(subjectInput, 'Order #99 confirmed');
        subjectInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        valueSetter.call(textInput, 'Hello from test');
        textInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      // Click Preview & lint -> invokes email.apiPlaygroundPreview and renders Trusted-Types-safe preview (zero srcDoc).
      const previewBtn = container.querySelector('[data-testid="email-api-playground-preview-btn"]')!;
      await act(async () => {
        previewBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      expect(recordedQueries.some((q) => q.path.join('.') === 'email.apiPlaygroundPreview')).toBe(true);
      const safePreview = container.querySelector('[data-testid="email-api-playground-safe-preview"]')!;
      expect(safePreview).not.toBeNull();
      expect(safePreview.textContent).toContain('Hello from test');
      expect(container.querySelector('iframe')).toBeNull();

      // Click Test Send -> invokes email.apiPlaygroundTestSend and displays queued status banner.
      const sendBtn = container.querySelector('[data-testid="email-api-playground-test-send-btn"]')!;
      await act(async () => {
        sendBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      expect(recordedMutations.some((m) => m.path.join('.') === 'email.apiPlaygroundTestSend')).toBe(true);
      expect(container.textContent).toContain('owner@acme.example');
      expect(container.textContent).toContain('01950000-0000-7000-8000-000000000701');

      // Click Webhook Ping -> STEP_UP_REQUIRED opens StepUpPrompt.
      const pingBtn = container.querySelector('[data-testid="email-api-webhook-ping-btn"]')!;
      await act(async () => {
        pingBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      expect(recordedMutations.some((m) => m.path.join('.') === 'email.webhooks.ping')).toBe(true);
      expect(container.querySelector('[data-testid="email-api-webhook-step-up"]')).not.toBeNull();
    } finally {
      setActiveLocale('vi');
      await domHarness.teardownScopedDom();
    }
  });

  it('live-updates snippets from Target Base URL with inline validation and verifies single/dual-secret HMAC client-side with zero network calls (#10874)', async () => {
    const domHarness = createScopedDomHarness();
    const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      client.onQuery = async (path) => {
        const key = path.join('.');
        if (key === 'email.templates') return { templates: [makeTemplate()], builtins: [] };
        if (key === 'email.template') return { template: makeTemplate(), versions: [], allowedFields: [] };
        if (key === 'email.domains') return { domains: [makeDomain()] };
        if (key === 'email.webhooks.list') return { items: [makeWebhook()], brokerAvailable: true };
        if (key === 'email.webhooks.deliveries') return { items: [] };
        return {};
      };

      const body = domHarness.installScopedDom();
      (globalThis.document as unknown as Record<string, unknown>).oninput = null;
      (globalThis.document as unknown as Record<string, unknown>).onchange = null;
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('en');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <EmailApiPlaygroundCard orgSlug="acme" apiOrigin="https://selfhost.acme.example" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      // Edit Target Base URL -> live-updates Send, Status, Discovery, and Contacts snippets in cURL and TypeScript.
      const baseUrlInput = container.querySelector('[data-testid="email-api-playground-base-url"]')!;
      await act(async () => {
        valueSetter.call(baseUrlInput, 'https://custom-mail.acme.example:9443/');
        baseUrlInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      const codeBox = () => container.querySelector('[data-testid="email-api-playground-snippet-code"]')!.textContent;
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/send');
      expect(container.querySelector('[data-testid="email-api-playground-base-url-error"]')).toBeNull();

      // Switch to Contacts & Automation + TypeScript -> reflects custom Target Base URL.
      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-workflow-contacts"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        container
          .querySelector('[data-testid="email-api-playground-snippet-ts"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/contacts/upsert');
      expect(codeBox()).toContain('/api/v1/email/subscriptions');
      expect(codeBox()).toContain('/api/v1/email/audiences/');
      expect(codeBox()).toContain('/api/v1/email/sequences/');

      // Switch to Message Status workflow and Python language tab.
      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-workflow-status"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/messages/');
      expect(codeBox()).toContain('/cancel');
      expect(container.querySelector('[data-testid="email-api-playground-openapi-url"]')!.textContent).toBe(
        'https://custom-mail.acme.example:9443/api/email/openapi.json',
      );
      expect(
        container.querySelector('[data-testid="email-api-playground-download-openapi"]')!.getAttribute('disabled'),
      ).not.toBeNull();
      expect(container.querySelector('[data-testid="email-api-playground-openapi-custom-hint"]')).not.toBeNull();

      // Switch to Batch and Suppressions v1.3 workflows (#11819)
      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-workflow-batch"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/send-batch');

      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-workflow-suppressions"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/suppressions');

      // Switch back to Message Status workflow and Python language tab.
      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-workflow-status"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      await act(async () => {
        container
          .querySelector('[data-testid="email-api-playground-snippet-python"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(codeBox()).toContain('urllib.request.Request');
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443/api/v1/email/messages/');

      // Enter invalid non-local http:// URL -> shows inline alert error and keeps last valid origin in snippet.
      await act(async () => {
        valueSetter.call(baseUrlInput, 'http://remote.acme.example');
        baseUrlInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      const baseUrlError = container.querySelector('[data-testid="email-api-playground-base-url-error"]');
      expect(baseUrlError).not.toBeNull();
      expect(baseUrlError!.getAttribute('role')).toBe('alert');
      expect(codeBox()).not.toContain('http://remote.acme.example');
      expect(codeBox()).toContain('https://custom-mail.acme.example:9443');

      // Switch Webhook HMAC code tab to Web Crypto and Python -> both reflect active origin.
      await act(async () => {
        container
          .querySelector('[data-testid="email-api-webhook-hmac-webcrypto"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="email-api-webhook-hmac-code"]')!.textContent).toContain(
        'crypto.subtle.importKey',
      );
      expect(container.querySelector('[data-testid="email-api-webhook-hmac-code"]')!.textContent).toContain(
        'https://custom-mail.acme.example:9443',
      );

      await act(async () => {
        container
          .querySelector('[data-testid="email-api-webhook-hmac-python"]')!
          .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="email-api-webhook-hmac-code"]')!.textContent).toContain(
        'hmac.compare_digest',
      );
      expect(container.querySelector('[data-testid="email-api-webhook-hmac-code"]')!.textContent).toContain(
        'https://custom-mail.acme.example:9443',
      );

      // Interactive client-side HMAC Verifier: verify dual-secret signature with zero network requests.
      const nowSec = String(Math.floor(Date.now() / 1000));
      const payloadJson = '{"eventId":"01950000-0000-7000-8000-000000000901","eventType":"email.delivered"}';
      const testSecret = 'local-test-secret-for-card';
      const validDigest = createHmac('sha256', testSecret).update(`${nowSec}.${payloadJson}`).digest('hex');
      const otherDigest = 'f'.repeat(64);

      const payloadField = container.querySelector('[data-testid="email-api-webhook-verifier-payload"]')!;
      const tsField = container.querySelector('[data-testid="email-api-webhook-verifier-timestamp"]')!;
      const sigField = container.querySelector('[data-testid="email-api-webhook-verifier-signature"]')!;
      const secretField = container.querySelector('[data-testid="email-api-webhook-verifier-secret"]')!;
      const verifyBtn = container.querySelector('[data-testid="email-api-webhook-verifier-submit"]')!;

      await act(async () => {
        valueSetter.call(payloadField, payloadJson);
        payloadField.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        valueSetter.call(tsField, nowSec);
        tsField.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        valueSetter.call(sigField, `v1=${otherDigest}, v1=${validDigest}`);
        sigField.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        valueSetter.call(secretField, testSecret);
        secretField.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      await act(async () => {
        verifyBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      await vi.waitFor(() => {
        const statusBadge = container.querySelector('[data-testid="email-api-webhook-verifier-status-badge"]');
        expect(statusBadge?.textContent).toBe('Verified');
      });
      expect(container.querySelector('[data-testid="email-api-webhook-verifier-digest"]')!.textContent).toBe(
        validDigest,
      );

      // Tamper payload -> rejects signature.
      await act(async () => {
        valueSetter.call(payloadField, `${payloadJson} `);
        payloadField.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      await act(async () => {
        verifyBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[data-testid="email-api-webhook-verifier-status-badge"]')?.textContent).toBe(
          'Signature mismatch',
        );
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      setActiveLocale('vi');
      await domHarness.teardownScopedDom();
    }
  });

  it('downloads OpenAPI 3.1 JSON via authenticated apiFetch against the signed-in API origin (#11196)', async () => {
    const domHarness = createScopedDomHarness();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          openapi: '3.1.0',
          servers: [{ url: 'https://api.ludy.so', description: 'Active validated Ludy API server origin' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ludy-test-openapi');
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
      client.onQuery = async (path) => {
        const key = path.join('.');
        if (key === 'email.templates') return { templates: [], builtins: [] };
        if (key === 'email.domains') return { domains: [] };
        if (key === 'email.webhooks.list') return { items: [], brokerAvailable: true };
        return {};
      };

      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('en');

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
                <EmailApiPlaygroundCard orgSlug="acme" apiOrigin="https://api.ludy.so" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      const downloadBtn = container.querySelector('[data-testid="email-api-playground-download-openapi"]')!;
      expect(downloadBtn.getAttribute('disabled')).toBeNull();

      await act(async () => {
        downloadBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [requestedUrl, requestInit] = fetchSpy.mock.calls[0]!;
      expect(requestedUrl).toBe('/api/email/openapi.json');
      const headers = Object.fromEntries(
        Object.entries((requestInit?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      expect(headers['authorization']).toBe('Bearer test-session-token');
      expect(headers['x-ludy-org']).toBe('acme');
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      fetchSpy.mockRestore();
      setActiveLocale('vi');
      await domHarness.teardownScopedDom();
    }
  });

  it('displays api.ludy.so and api.ludy.vn dynamically in snippets, webhook HMAC guide, and OpenAPI URL (#11196)', () => {
    for (const activeApiOrigin of ['https://api.ludy.so', 'https://api.ludy.vn'] as const) {
      const html = renderWithIntl('en', <EmailApiPlaygroundCard orgSlug="acme" apiOrigin={activeApiOrigin} />);
      expect(html).toContain(`${activeApiOrigin}/api/v1/email/send`);
      expect(html).toContain(`${activeApiOrigin}/api/email/openapi.json`);
      expect(html).toContain(`Verify Ludy Email API webhooks for ${activeApiOrigin}`);
    }
  });
});
