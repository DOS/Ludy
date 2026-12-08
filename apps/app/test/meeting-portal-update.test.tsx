// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for the post-meeting Client Portal status update draft panel (#6674, Round 4 #932).
// Verifies gating (published minutes + >= 1 live manageable link), deterministic draft prefill (AI-off parity),
// Vy rewrite button gated on useAiAvailability('meetings') with formatted cost, explicit warning banner,
// >= 44 px touch targets, WCAG 2.5.3 labels, /o/$slug/projects/$id link, and VI/EN catalog completeness.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter, MeetingPortalUpdateSource } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const modules = vi.hoisted(() => ({ current: ['kernel', 'meetings', 'projects'] as string[] }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: modules.current }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> }) =>
      createElement('a', { href: `${to}?${new URLSearchParams(params ?? {}).toString()}`, ...rest }, children),
  };
});

const { MeetingPortalUpdate, VyProposalNotice, vyRewriteAction } = await import('../src/components/meeting-portal-update.tsx');

const MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const PROJECT_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const LINK_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';

const SOURCE: MeetingPortalUpdateSource = {
  meetingId: MEETING_ID,
  hasPublishedMinutes: true,
  projects: [
    {
      projectId: PROJECT_ID,
      projectName: 'Website Acme',
      links: [{ portalLinkId: LINK_ID, label: 'Acme Client Portal' }],
    },
  ],
  defaultDraft: {
    title: 'Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)',
    bodyMd: 'Tóm tắt trao đổi:\nHoàn tất giao diện trang chủ.\n\nCác bước tiếp theo:\n- Bàn giao thanh toán QR',
  },
  ai: {
    enabled: true,
    reason: null,
    estimate: { inputTokens: 1200, outputTokens: 450, cost: '0.0025' },
  },
  minutes: {
    title: 'Nghiệm thu tuần 1',
    date: '2026-10-15',
    language: 'vi',
    summary: 'Hoàn tất giao diện trang chủ.',
    decisions: [],
    items: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e', title: 'Bàn giao thanh toán QR', whenDate: null }],
  },
};

function renderPanel(
  source: MeetingPortalUpdateSource | null,
  locale: 'en' | 'vi' = 'en',
  meter?: Partial<AiMeter>,
) {
  if (source) {
    client.current.setQueryData(['meetings', 'portalUpdate', 'source'], source);
  }
  if (meter) {
    client.current.setQueryData(['ai', 'meter'], {
      aiOn: true,
      state: 'ok',
      resetAt: '2026-11-01T00:00:00.000Z',
      percent: 10,
      ...meter,
    });
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingPortalUpdate', () => {
  beforeEach(() => {
    client.current.clear();
    modules.current = ['kernel', 'meetings', 'projects'];
  });

  it('renders nothing when minutes are unpublished, projects have no live links, or projects module is off', () => {
    expect(renderPanel({ ...SOURCE, hasPublishedMinutes: false, defaultDraft: null })).toBe('');
    expect(renderPanel({ ...SOURCE, projects: [] })).toBe('');
    modules.current = ['kernel', 'meetings'];
    expect(renderPanel(SOURCE)).toBe('');
  });

  it('tells the person what the default draft left out, and says nothing when it left out nothing (#7194)', () => {
    const left = renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: true, lines: 2 } } }, 'en');
    expect(left).toContain('data-testid="portal-update-left-out"');
    expect(left).toContain(en.meetings.portalUpdate.leftOutSummary);
    expect(left).toContain('2 decision or item line(s)');
    client.current.clear();
    expect(renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: false, title: true, lines: 0 } } }, 'en')).toContain(en.meetings.portalUpdate.leftOutTitle);
    client.current.clear();
    expect(renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: false, lines: 0 } } }, 'en')).not.toContain('portal-update-left-out');
    expect(renderPanel(SOURCE, 'en')).not.toContain('portal-update-left-out');
  });

  it('renders prefilled deterministic draft, warning banner, project link, 44px targets, and Vy rewrite with formatted cost when AI is ready', () => {
    const html = renderPanel(SOURCE, 'vi', { aiOn: true, state: 'ok' });
    expect(html).toContain('data-testid="meeting-portal-update"');
    expect(html).toContain('Website Acme');
    expect(html).toContain('Acme Client Portal');
    expect(html).toContain(viMessages.meetings.portalUpdate.warning);
    expect(html).toContain('Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)');
    expect(html).toContain('Bàn giao thanh toán QR');
    expect(html).toContain('data-testid="portal-update-vy-btn"');
    expect(html).toContain(viMessages.meetings.portalUpdate.vyRewriteBtn);
    expect(html).toContain('data-testid="portal-update-vy-estimate"');
    expect(html).toContain('data-testid="portal-update-save-btn"');
    expect(html).toContain(viMessages.meetings.portalUpdate.saveDraftBtn);
    expect(html).toContain('/o/$slug/projects/$id');
    expect(html).toContain('min-h-11');
  });

  it('hides Vy rewrite button when AI is off while keeping deterministic draft and Save draft active', () => {
    const htmlOffMeter = renderPanel(
      { ...SOURCE, ai: { enabled: false, reason: 'off', estimate: null } },
      'en',
      { aiOn: false },
    );
    expect(htmlOffMeter).not.toContain('data-testid="portal-update-vy-btn"');
    expect(htmlOffMeter).toContain('data-testid="portal-update-save-btn"');
    expect(htmlOffMeter).toContain(en.meetings.portalUpdate.saveDraftBtn);
    expect(htmlOffMeter).toContain('Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)');
  });

  it('marks Vy button aria-disabled with reason when AI budget is spent', () => {
    const htmlBudget = renderPanel(
      { ...SOURCE, ai: { enabled: false, reason: 'budget', estimate: null } },
      'en',
      { aiOn: true, state: 'stop' },
    );
    expect(htmlBudget).toContain('data-testid="portal-update-vy-btn"');
    expect(htmlBudget).toContain('aria-disabled="true"');
    expect(htmlBudget).toContain(en.meetings.portalUpdate.blocked.budget);
    expect(htmlBudget).toContain('data-testid="portal-update-save-btn"');
  });

  it('puts a Vy rewrite in the editor only when the person has not typed there since, and asks otherwise (#7197)', () => {
    const used = { ai: 'used', title: 'Cập nhật', bodyMd: 'Nội dung mới.' } as const;
    expect(vyRewriteAction(used, false)).toBe('apply');
    expect(vyRewriteAction(used, true)).toBe('ask');
    // Nothing to apply or ask when Vy gave no text.
    expect(vyRewriteAction({ ai: 'refused', title: null, bodyMd: null }, false)).toBe('none');
    expect(vyRewriteAction({ ai: 'used', title: 'Cập nhật', bodyMd: null }, true)).toBe('none');
    expect(vyRewriteAction({ ai: 'budget', title: null, bodyMd: null }, true)).toBe('none');
  });

  it('asks before Vy replaces the person\'s text: a group with the question and the two choices, in both languages', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en.meetings.portalUpdate : viMessages.meetings.portalUpdate;
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <VyProposalNotice onUse={() => {}} onKeep={() => {}} />
        </IntlProvider>,
      );
      expect(html).toContain('data-testid="portal-update-vy-proposal"');
      expect(html).toContain(messages.vyProposalAsk);
      expect(html).toContain('data-testid="portal-update-vy-use"');
      expect(html).toContain(messages.vyProposalUse);
      expect(html).toContain('data-testid="portal-update-vy-keep"');
      expect(html).toContain(messages.vyProposalKeep);
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('has matching VI/EN portalUpdate, command, and aiMeter feature labels with zero em/en dashes', () => {
    expect(Object.keys(viMessages.meetings.portalUpdate).sort()).toEqual(
      Object.keys(en.meetings.portalUpdate).sort(),
    );
    expect(viMessages.commands.meetings.portal_update.source).toBeTruthy();
    expect(en.commands.meetings.portal_update.source).toBeTruthy();
    expect(viMessages.aiMeter.features.meetings_portal_update_draft).toBeTruthy();
    expect(en.aiMeter.features.meetings_portal_update_draft).toBeTruthy();
    for (const s of [
      viMessages.meetings.portalUpdate.desc,
      viMessages.meetings.portalUpdate.warning,
      en.meetings.portalUpdate.desc,
      en.meetings.portalUpdate.warning,
      viMessages.aiMeter.features.meetings_portal_update_draft,
      en.aiMeter.features.meetings_portal_update_draft,
    ]) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
