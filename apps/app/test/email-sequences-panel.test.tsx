// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for EmailSequencesPanel and sandboxed step preview (#8770).
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailSequenceFunnel, EmailSequenceList, EmailTopic } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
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
            queryFn: () => Promise.resolve({ sequences: [] }),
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
  };
});

const { EmailSequencesPanel, buildSandboxedStepPreviewHtml } = await import('../src/components/email-sequences-panel.tsx');
const { EmailSequenceFunnelPanel } = await import('../src/components/email-sequence-funnel-panel.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('EmailSequencesPanel UI (#8770)', () => {
  const sampleTopics: EmailTopic[] = [
    {
      id: '00000000-0000-7000-8000-000000000001',
      name: 'Bản tin tuần',
      preferenceText: 'Nhận bản tin hằng tuần',
      isDefault: true,
      archivedAt: null,
      welcomeTemplateId: null,
      welcomeTemplateName: null,
      subscribedCount: 12,
      pendingCount: 2,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  it('renders sequence list cards with status badges and enrollment pills in VI and EN', () => {
    const seqList: EmailSequenceList = {
      sequences: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          name: 'Chào mừng khách mới',
          topicId: sampleTopics[0]!.id,
          topicName: sampleTopics[0]!.name,
          triggerKind: 'topic_subscribed',
          triggerConfig: null,
          status: 'active',
          stopOnReply: true,
          stopOnUnsubscribe: true,
          utmEnabled: true,
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
          currentContentHash: 'a'.repeat(64),
          approvedContentHash: 'a'.repeat(64),
          approvedBy: '00000000-0000-7000-8000-000000000099',
          approvedAt: '2026-12-10T00:00:00.000Z',
          aiDrafted: false,
          stepCount: 3,
          counts: {
            active: 5,
            completed: 12,
            stoppedUnsubscribed: 1,
            stoppedReplied: 2,
            stoppedSuppressed: 0,
            stoppedManual: 0,
            paused: 0,
            total: 20,
          },
          createdBy: '00000000-0000-7000-8000-000000000099',
          updatedBy: '00000000-0000-7000-8000-000000000099',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    };
    client.current.setQueryData(['email', 'sequences', {}], seqList);

    const htmlVi = renderWithIntl('vi', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlVi).toContain('Chào mừng khách mới');
    expect(htmlVi).toContain('Đang chạy: 5');
    expect(htmlVi).toContain('Hoàn tất: 12');
    expect(htmlVi).toContain('Đã dừng: 3');

    const htmlEn = renderWithIntl('en', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlEn).toContain('Active: 5');
    expect(htmlEn).toContain('Completed: 12');
    expect(htmlEn).toContain('Stopped: 3');
  });

  it('renders CRM trigger badges (tag_added, deal_won, deal_lost, manual_api) in VI and EN without em dashes (#11817)', () => {
    const base = {
      topicId: sampleTopics[0]!.id,
      topicName: sampleTopics[0]!.name,
      status: 'active' as const,
      stopOnReply: true,
      stopOnUnsubscribe: true,
      utmEnabled: true,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      currentContentHash: 'b'.repeat(64),
      approvedContentHash: 'b'.repeat(64),
      approvedBy: '00000000-0000-7000-8000-000000000099',
      approvedAt: '2026-12-10T00:00:00.000Z',
      aiDrafted: false,
      stepCount: 2,
      counts: {
        active: 1,
        completed: 0,
        stoppedUnsubscribed: 0,
        stoppedReplied: 0,
        stoppedSuppressed: 0,
        stoppedManual: 0,
        paused: 0,
        total: 1,
      },
      createdBy: '00000000-0000-7000-8000-000000000099',
      updatedBy: '00000000-0000-7000-8000-000000000099',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    const crmSeqList: EmailSequenceList = {
      sequences: [
        { ...base, id: '00000000-0000-7000-8000-000000000021', name: 'Chuỗi VIP', triggerKind: 'tag_added', triggerConfig: { tag: 'VIP' } },
        { ...base, id: '00000000-0000-7000-8000-000000000022', name: 'Chào mừng sau chốt đơn', triggerKind: 'deal_won', triggerConfig: { stageId: '00000000-0000-7000-8000-000000000088' } },
        { ...base, id: '00000000-0000-7000-8000-000000000023', name: 'Chăm sóc lại cơ hội thua', triggerKind: 'deal_lost', triggerConfig: null },
        { ...base, id: '00000000-0000-7000-8000-000000000024', name: 'Chuỗi API thủ công', triggerKind: 'manual_api', triggerConfig: null },
      ],
    };
    client.current.setQueryData(['email', 'sequences', {}], crmSeqList);

    const htmlVi = renderWithIntl('vi', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlVi).toContain('Gắn thẻ: VIP');
    expect(htmlVi).toContain('Khi thắng cơ hội (lọc giai đoạn)');
    expect(htmlVi).toContain('Khi thua cơ hội');
    expect(htmlVi).toContain('Thủ công / API');
    expect(htmlVi).not.toMatch(/[\u2014\u2013]/);
    expect(htmlVi).not.toContain('Hỏi Uy');

    const htmlEn = renderWithIntl('en', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlEn).toContain('Tag added: VIP');
    expect(htmlEn).toContain('When deal won (filtered stage)');
    expect(htmlEn).toContain('When deal lost');
    expect(htmlEn).toContain('Manual / API');
    expect(htmlEn).not.toMatch(/[\u2014\u2013]/);
    expect(htmlEn).not.toContain('Ask Uy');
  });

  it('escapes HTML and drops javascript: button URLs in sandboxed preview HTML', () => {
    const html = buildSandboxedStepPreviewHtml({
      subject: '<script>alert(1)</script>',
      preheader: '<b>pre</b>',
      locale: 'vi',
      blocks: [
        { type: 'heading', level: 2, text: '<img src=x onerror=alert(1)>' },
        { type: 'text', text: 'Safe body' },
        { type: 'button', label: 'Bad CTA', url: 'javascript:alert(1)' },
        { type: 'button', label: 'Good CTA', url: 'https://ludy.vn/offer' },
      ],
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('https://ludy.vn/offer');
    expect(html).toContain('[QC]');
  });

  it('renders EmailSequenceFunnelPanel KPIs, step progressbars, Uy deterministic findings, and zero coworker chat controls in VI and EN (#10762)', () => {
    const seqId = '00000000-0000-7000-8000-000000000010';
    const makeFunnel = (language: 'vi' | 'en'): EmailSequenceFunnel => ({
      sequence: {
        id: seqId,
        name: 'Chào mừng khách mới',
        status: 'active',
        topicName: 'Bản tin tuần',
        stepCount: 2,
        stopOnReply: true,
        stopOnUnsubscribe: true,
      },
      filters: {
        dateRange: '30d',
        statusFilter: 'all',
        language,
      },
      truncated: false,
      trackingCapabilities: {
        openTrackingSupported: false,
        clickTrackingSupported: false,
      },
      kpis: {
        enrolled: 20,
        active: 3,
        completed: 12,
        completionRatePct: 60,
        totalSent: 35,
        delivered: 33,
        deliveryRatePct: 94.3,
        bounced: 2,
        hardBounced: 1,
        softBounced: 1,
        bounceRatePct: 5.7,
        complained: 0,
        replied: 3,
        replyRatePct: 15,
        unsubscribed: 1,
        suppressed: 1,
        manualStopped: 0,
        negativeExits: 2,
        negativeExitRatePct: 10,
        paused: 0,
        preStep1Stopped: 0,
      },
      steps: [
        {
          stepId: '00000000-0000-7000-8000-000000000101',
          stepOrder: 1,
          delayHours: 0,
          subject: 'Chào mừng bạn mới',
          reached: 20,
          waiting: 0,
          progressedToNext: 13,
          sent: 20,
          delivered: 19,
          bounced: 1,
          hardBounced: 1,
          softBounced: 0,
          complained: 0,
          queued: 0,
          failed: 0,
          replied: 3,
          unsubscribed: 0,
          suppressed: 0,
          manualStopped: 0,
          negativeExits: 0,
          deliveryRatePct: 95,
          bounceRatePct: 5,
          replyRatePct: 15,
          unsubscribeRatePct: 0,
          negativeExitRatePct: 0,
          conversionFromPrevPct: null,
          dropoffFromPrevPct: null,
          reachSharePct: 100,
        },
        {
          stepId: '00000000-0000-7000-8000-000000000102',
          stepOrder: 2,
          delayHours: 72,
          subject: 'Hướng dẫn nhanh',
          reached: 13,
          waiting: 3,
          progressedToNext: 0,
          sent: 15,
          delivered: 14,
          bounced: 1,
          hardBounced: 0,
          softBounced: 1,
          complained: 0,
          queued: 0,
          failed: 0,
          replied: 0,
          unsubscribed: 1,
          suppressed: 1,
          manualStopped: 0,
          negativeExits: 2,
          deliveryRatePct: 93.3,
          bounceRatePct: 6.7,
          replyRatePct: 0,
          unsubscribeRatePct: 7.7,
          negativeExitRatePct: 15.4,
          conversionFromPrevPct: 65,
          dropoffFromPrevPct: 35,
          reachSharePct: 65,
        },
      ],
      uyFindings: [
        {
          code: 'steep_dropoff_step',
          severity: 'warning',
          stepOrder: 2,
          title: language === 'vi' ? 'Giảm mạnh từ bước 1 sang bước 2 (35%)' : 'Steep drop-off from step 1 to step 2 (35%)',
          detail: language === 'vi' ? 'Chỉ 13/20 liên hệ đi tiếp.' : 'Only 13/20 contacts progressed.',
          recommendation: language === 'vi' ? 'Kiểm tra lại độ trễ giữa hai bước.' : 'Review the delay between steps.',
        },
      ],
    });

    client.current.setQueryData(
      ['email', 'sequenceFunnel', { sequenceId: seqId, dateRange: '30d', statusFilter: 'all', language: 'vi' }],
      makeFunnel('vi'),
    );
    const htmlVi = renderWithIntl('vi', <EmailSequenceFunnelPanel sequenceId={seqId} />);
    expect(htmlVi).toContain('Phễu chuyển đổi theo bước');
    expect(htmlVi).toContain('role="progressbar"');
    expect(htmlVi).toContain('aria-valuenow="100"');
    expect(htmlVi).toContain('aria-valuenow="65"');
    expect(htmlVi).toContain('Đi tiếp: 65%');
    expect(htmlVi).toContain('Giảm: 35%');
    expect(htmlVi).toContain('Giảm mạnh từ bước 1 sang bước 2 (35%)');
    expect(htmlVi).toContain('sequence-funnel-ai-summary-button');
    // Strict Vy-only compliance: zero "Hỏi Uy" or coworker chat controls.
    expect(htmlVi).not.toContain('Hỏi Uy');
    expect(htmlVi).not.toContain('Ask Uy');
    expect(htmlVi).not.toMatch(/[\u2014\u2013]/);

    client.current.setQueryData(
      ['email', 'sequenceFunnel', { sequenceId: seqId, dateRange: '30d', statusFilter: 'all', language: 'en' }],
      makeFunnel('en'),
    );
    const htmlEn = renderWithIntl('en', <EmailSequenceFunnelPanel sequenceId={seqId} />);
    expect(htmlEn).toContain('Step-level funnel analytics');
    expect(htmlEn).toContain('Next: 65%');
    expect(htmlEn).toContain('Drop-off: 35%');
    expect(htmlEn).toContain('Steep drop-off from step 1 to step 2 (35%)');
    expect(htmlEn).not.toContain('Ask Uy');
    expect(htmlEn).not.toMatch(/[\u2014\u2013]/);
  });
});
