// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for #13810: EmailBlockComposer, template picker, Create campaign from template,
// external test-send validation, and Desktop (600px) / Mobile (375px) campaign preview toggle.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailCampaign, EmailCampaignDetail, EmailTemplateList, EmailTopic } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  onQuery: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => (client.onQuery ? client.onQuery(path, options?.input) : Promise.resolve({})),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: Record<string, unknown>) => ({
            ...options,
            mutationFn: () => Promise.resolve({}),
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
    fetchEmailPreviewTicket: vi.fn(async () => ({ previewUrl: 'https://usercontent.example.com/api/email/preview?t=1' })),
    isTrustedEmailPreviewUrl: (url: string) => url.startsWith('https://usercontent.example.com/api/email/preview'),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      (open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children)),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      side: _side,
      showCloseButton: _showCloseButton,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      [k: string]: unknown;
    }) => createElement('div', rest, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EmailCampaignsPanel } = await import('../src/components/email-campaigns-panel.tsx');
const { EmailSequencesPanel } = await import('../src/components/email-sequences-panel.tsx');
const { EmailTemplatesPanel } = await import('../src/components/email-templates-panel.tsx');

const sampleTopic: EmailTopic = {
  id: '00000000-0000-7000-8000-000000000001',
  name: 'Newsletter',
  preferenceText: 'Receive newsletter updates',
  isDefault: true,
  archivedAt: null,
  welcomeTemplateId: null,
  welcomeTemplateName: null,
  subscribedCount: 5,
  pendingCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleCampaign: EmailCampaign = {
  id: '00000000-0000-7000-8000-000000000050',
  name: 'Spring launch',
  topicId: sampleTopic.id,
  topicName: sampleTopic.name,
  audienceId: '00000000-0000-7000-8000-000000000002',
  audienceName: 'All subscribers',
  locale: 'en',
  fromLocalPart: 'news',
  replyTo: 'hello@example.test',
  subject: 'Spring release',
  preheader: 'See what is new',
  blocks: [{ type: 'text', text: 'Hello {{recipient_name}}' }],
  status: 'draft',
  pauseReason: null,
  revision: 1,
  contentHash: 'a'.repeat(64),
  aiDrafted: false,
  abEnabled: false,
  abSubjectB: null,
  abPreheaderB: null,
  abSplitPercent: null,
  abWaitHours: null,
  abWinnerMetric: null,
  abWinner: null,
  abWinnerReason: null,
  abWinnerDecidedAt: null,
  abTestStartedAt: null,
  utmEnabled: true,
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  scheduledAt: null,
  startedAt: null,
  sentAt: null,
  pausedAt: null,
  cancelledAt: null,
  totalRecipients: 0,
  queuedCount: 0,
  skippedCount: 0,
  createdBy: '00000000-0000-7000-8000-000000000099',
  lintIssues: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleMarketingStatus = {
  setting: {
    qcLabelEnabled: false,
    fourEyesEnabled: false,
    fourEyesAbove: 500,
    clickTrackingEnabled: false,
    openTrackingEnabled: false,
    monthlySendCap: null,
    apiDailySendCap: 1000,
    warmupDailyCap: 50,
    maxDailyCap: 500,
    guardPausedAt: null,
    guardPauseReason: null,
    guardResumedAt: null,
    guardResumeReason: null,
  },
  metrics: {
    windowDays: 7,
    sentCount: 0,
    complaintCount: 0,
    hardBounceCount: 0,
    complaintRate: 0,
    hardBounceRate: 0,
    sentToday: 0,
    effectiveDailyCap: 50,
    sentThisMonth: 0,
    effectiveMonthlyCap: 10000,
    apiDailySentToday: 0,
    complaintsSupported: false,
  },
};

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('Email composer, template picker, preview toggle, and external test-send (#13810)', () => {
  it('shows Create campaign from template only for published campaign templates', () => {
    const publishedId = '00000000-0000-7000-8000-000000000091';
    const draftId = '00000000-0000-7000-8000-000000000092';
    const templatesData: EmailTemplateList = {
      templates: [
        {
          id: publishedId,
          kind: 'campaign',
          slot: null,
          apiSlug: null,
          locale: 'en',
          name: 'Published Promo',
          subject: 'Big Sale',
          preheader: 'Up to 30% off',
          blocks: [{ type: 'text', text: 'Hello' }],
          publishedVersion: 2,
          archivedAt: null,
          aiDrafted: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          lintIssues: [],
        },
        {
          id: draftId,
          kind: 'campaign',
          slot: null,
          apiSlug: null,
          locale: 'en',
          name: 'Draft Promo',
          subject: 'WIP',
          preheader: '',
          blocks: [{ type: 'text', text: 'Draft' }],
          publishedVersion: null,
          archivedAt: null,
          aiDrafted: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          lintIssues: [],
        },
      ],
      builtins: [],
    };
    client.current.setQueryData(['email', 'templates'], templatesData);
    client.current.setQueryData(['email', 'templateStarters', { locale: 'en' }], { starters: [] });

    const html = renderWithIntl(
      'en',
      <EmailTemplatesPanel localizationPack="global" onCreateCampaignFromTemplate={() => undefined} />,
    );
    expect(html).toContain(`create-campaign-from-template-${publishedId}`);
    expect(html).not.toContain(`create-campaign-from-template-${draftId}`);
    expect(html).toContain('Create campaign from template');
  });

  it('wires EmailBlockComposer and EmailTemplatePicker into Campaign composer when seeded from template', async () => {
    const domHarness = createScopedDomHarness();
    const consumed = vi.fn();
    try {
      client.onQuery = async (path) => {
        if (path[1] === 'campaigns') return { campaigns: [sampleCampaign] };
        if (path[1] === 'audiences') return { audiences: [] };
        if (path[1] === 'templates') return { templates: [], builtins: [] };
        if (path[1] === 'templateStarters') return { starters: [] };
        if (path[1] === 'domains') return { domains: [] };
        if (path[1] === 'marketingStatus') return sampleMarketingStatus;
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
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <EmailCampaignsPanel
                  topics={[sampleTopic]}
                  role="owner"
                  localizationPack="global"
                  initialTemplateSeed={{
                    key: 'seed-1',
                    name: 'Seeded Campaign',
                    locale: 'en',
                    subject: 'Seeded Subject',
                    preheader: 'Seeded Preheader',
                    blocks: [{ type: 'heading', level: 2, text: 'Seeded Heading' }],
                    aiDrafted: true,
                  }}
                  onTemplateSeedConsumed={consumed}
                />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(consumed).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="email-campaign-composer-sheet"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-campaign-template-picker"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-block-composer"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-campaign-ai-tainted-banner"]')).not.toBeNull();
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('validates external test-send emails and toggles Desktop (600px) / Mobile (375px) preview in campaign detail', async () => {
    const domHarness = createScopedDomHarness();
    const detailData: EmailCampaignDetail = {
      campaign: sampleCampaign,
      estimatedEligibleCount: 0,
      fourEyesRequired: false,
      approvals: [],
      counts: {
        total: 0,
        pending: 0,
        queued: 0,
        skipped: 0,
        sent: 0,
        delivered: 0,
        bounced: 0,
        complained: 0,
        suppressed: 0,
        failed: 0,
        ambiguous: 0,
      },
      recipients: [],
      analytics: {
        clickTrackingEnabled: false,
        openTrackingEnabled: false,
        sentCount: 0,
        deliveredCount: 0,
        bouncedCount: 0,
        hardBouncedCount: 0,
        softBouncedCount: 0,
        complainedCount: 0,
        unsubscribedCount: 0,
        totalClicks: 0,
        openCount: 0,
        links: [],
        ab: null,
      },
    };
    try {
      client.onQuery = async (path) => {
        if (path[1] === 'campaigns') return { campaigns: [sampleCampaign] };
        if (path[1] === 'campaign') return detailData;
        if (path[1] === 'campaignLinkAnalytics') return { campaignId: sampleCampaign.id, links: [] };
        if (path[1] === 'audiences') return { audiences: [] };
        if (path[1] === 'org' || path[0] === 'org') return { role: 'owner', members: [] };
        if (path[1] === 'domains') return { domains: [] };
        if (path[1] === 'marketingStatus') return sampleMarketingStatus;
        return {};
      };

      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('en');
      const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <EmailCampaignsPanel topics={[sampleTopic]} role="owner" localizationPack="global" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      const inspectBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent.trim() === catalog('en').email.campaigns.inspectButton)!;
      await act(async () => {
        inspectBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="email-campaign-test-send-card"]')).not.toBeNull();
      const extInput = container.querySelector('[data-testid="email-campaign-test-external-emails"]')!;
      const sendBtn = container.querySelector('[data-testid="email-campaign-test-send-button"]')!;
      expect(sendBtn.getAttribute('disabled')).not.toBeNull();

      await act(async () => {
        valueSetter.call(extInput, 'invalid-email');
        extInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        for (let i = 0; i < 2; i += 1) await Promise.resolve();
      });
      expect(container.textContent).toContain('Invalid email address(es): invalid-email');
      expect(sendBtn.getAttribute('disabled')).not.toBeNull();

      await act(async () => {
        valueSetter.call(extInput, 'qa@example.test');
        extInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        for (let i = 0; i < 2; i += 1) await Promise.resolve();
      });
      expect(sendBtn.getAttribute('disabled')).toBeNull();

      // Open preview and toggle Desktop -> Mobile.
      const previewBtn = container
        .querySelectorAll('button')
        .find((b) => b.textContent.trim() === catalog('en').email.campaigns.previewButton)!;
      await act(async () => {
        previewBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      const frameWrap = container.querySelector('[data-testid="email-campaign-preview-frame-wrap"]')!;
      expect(frameWrap.getAttribute('data-viewport')).toBe('desktop');

      const mobileBtn = container.querySelector('[data-testid="email-campaign-preview-mobile"]')!;
      await act(async () => {
        mobileBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="email-campaign-preview-frame-wrap"]')?.getAttribute('data-viewport')).toBe('mobile');
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('wires EmailBlockComposer and EmailTemplatePicker into Sequence step editor', async () => {
    const domHarness = createScopedDomHarness();
    try {
      client.onQuery = async (path) => {
        if (path[1] === 'sequences') return { sequences: [] };
        if (path[1] === 'templates') return { templates: [], builtins: [] };
        if (path[1] === 'templateStarters') return { starters: [] };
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
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <EmailSequencesPanel topics={[sampleTopic]} role="owner" localizationPack="global" />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      const newBtn = container.querySelector('[data-testid="email-sequence-new-button"]')!;
      await act(async () => {
        newBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });

      expect(container.querySelector('[data-testid="email-sequence-template-picker"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-block-composer"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-sequence-step-subject-input"]')).not.toBeNull();
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('inserts merge fields at visible caret without corrupting [QC] when qcLabelEnabled is true', async () => {
    const domHarness = createScopedDomHarness();
    const qcMarketingStatus = {
      ...sampleMarketingStatus,
      setting: { ...sampleMarketingStatus.setting, qcLabelEnabled: true },
    };
    try {
      client.onQuery = async (path) => {
        if (path[1] === 'campaigns') return { campaigns: [sampleCampaign] };
        if (path[1] === 'audiences') return { audiences: [] };
        if (path[1] === 'templates') return { templates: [], builtins: [] };
        if (path[1] === 'templateStarters') return { starters: [] };
        if (path[1] === 'domains') return { domains: [] };
        if (path[1] === 'marketingStatus') return qcMarketingStatus;
        return {};
      };
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      setActiveLocale('vi');
      const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

      await act(async () => {
        root.render(
          <I18nProvider>
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <EmailCampaignsPanel
                  topics={[sampleTopic]}
                  role="owner"
                  localizationPack="vn"
                  initialTemplateSeed={{
                    key: 'qc-seed-1',
                    name: 'QC Test',
                    locale: 'vi',
                    subject: 'Hello',
                    preheader: '',
                    blocks: [{ type: 'text', text: 'Body' }],
                    aiDrafted: false,
                  }}
                />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      const subjectInput = container.querySelector('#email-campaign-subject')!;
      await act(async () => {
        if (subjectInput.type === '') subjectInput.type = 'text';
        valueSetter.call(subjectInput, 'Hi there');
        (subjectInput as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = 8;
        (subjectInput as unknown as { selectionStart: number; selectionEnd: number }).selectionEnd = 8;
        subjectInput.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: true });
        subjectInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      const chip = container.querySelector('[data-testid="merge-chip-recipient_name"]')!;
      await act(async () => {
        chip.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      expect((subjectInput as unknown as { value: string }).value).toBe('Hi there{{recipient_name}}');
      expect((subjectInput as unknown as { value: string }).value).not.toContain('[QC');
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });

  it('drops stale Create campaign from template callback if EmailTemplatesPanel unmounts before fetch resolves', async () => {
    const publishedId = '00000000-0000-7000-8000-000000000099';
    const templatesData: EmailTemplateList = {
      templates: [
        {
          id: publishedId,
          kind: 'campaign',
          slot: null,
          apiSlug: null,
          locale: 'en',
          name: 'Published Sale',
          subject: 'Draft Subject',
          preheader: '',
          blocks: [{ type: 'text', text: 'Draft Body' }],
          publishedVersion: 1,
          archivedAt: null,
          aiDrafted: false,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          lintIssues: [],
        },
      ],
      builtins: [],
    };
    let resolveDetail!: (value: unknown) => void;
    const onCreate = vi.fn();
    const domHarness = createScopedDomHarness();
    try {
      client.onQuery = (path) => {
        if (path[1] === 'templates') return Promise.resolve(templatesData);
        if (path[1] === 'templateStarters') return Promise.resolve({ starters: [] });
        if (path[1] === 'template') {
          return new Promise((resolve) => {
            resolveDetail = resolve;
          });
        }
        return Promise.resolve({});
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
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <EmailTemplatesPanel localizationPack="global" onCreateCampaignFromTemplate={onCreate} />
              </IntlProvider>
            </QueryClientProvider>
          </I18nProvider>,
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      const createBtn = container.querySelector(`[data-testid="create-campaign-from-template-${publishedId}"]`)!;
      expect(createBtn).not.toBeNull();
      await act(async () => {
        createBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });

      // Unmount before template detail fetch resolves.
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      await act(async () => {
        resolveDetail({
          template: templatesData.templates[0],
          versions: [
            {
              id: '00000000-0000-7000-8000-000000000100',
              templateId: publishedId,
              version: 1,
              subject: 'Published Subject',
              preheader: 'Published Preheader',
              blocks: [{ type: 'text', text: 'Published Body' }],
              textBody: 'Published Body',
              contentSha256: 'a'.repeat(64),
              publishedBy: '00000000-0000-7000-8000-000000000099',
              publishedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(onCreate).not.toHaveBeenCalled();
    } finally {
      client.onQuery = null;
      await domHarness.teardownScopedDom();
      client.current.clear();
    }
  });
});
