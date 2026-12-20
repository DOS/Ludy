// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17F Slice 3a (Refs #8342): UI & i18n unit tests for @Vy Intake Triage Assist & Polite Vietnamese Reply Draft.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTriageListResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  listData: null as ProjectTriageListResult | null,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'meetings', 'crm'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000011' }),
  Link: ({ children, to, params: _p, search: _s, ...props }: Record<string, unknown>) =>
    createElement('a', { href: String(to ?? '#'), ...props }, children as never),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string; closeLabel?: string }) =>
    createElement(tag, p['data-testid'] ? { 'data-testid': p['data-testid'] } : null, p.children);
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) => (p.open ? createElement('div', null, p.children) : null),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('span'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: ['orpc', ...path, args?.input ?? {}],
            queryFn: async () => state.listData,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => opts;
        }
        if (prop === 'key') return () => ['orpc', ...path];
        return node([...path, prop]);
      },
      apply() {
        return Promise.resolve({});
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => String(e),
  };
});

const { ProjectTriageVyPanel } = await import('../src/components/projects/project-triage-vy-panel.tsx');
const { ProjectTriagePanel } = await import('../src/components/project-triage-panel.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const ITEM_ID = '00000000-0000-4000-8000-000000000101';

const SAMPLE_LIST: ProjectTriageListResult = {
  items: [
    {
      id: ITEM_ID,
      projectId: PROJECT_ID,
      projectName: 'Website bán hàng ABC',
      projectVisibility: 'org',
      sourceType: 'manual',
      sourceId: null,
      sourceChannel: 'manual',
      sourceMessageId: null,
      sourceContactLabel: null,
      sourceLabel: null,
      slaDueAt: null,
      clientNotifiedAt: null,
      clientNotifiedBy: null,
      linkedTask: null,
      readyToNotifyClient: false,
      status: 'pending',
      priority: 'high',
      title: 'Khách báo lỗi thanh toán giỏ hàng',
      description: 'Cần kiểm tra lại trang xác nhận đơn hàng.',
      tainted: true,
      snoozedUntil: null,
      snoozeElapsed: false,
      acceptedTaskId: null,
      mergedIntoTaskId: null,
      declineReason: null,
      triagedBy: null,
      triagedByName: null,
      triagedAt: null,
      createdBy: '00000000-0000-4000-8000-000000000501',
      createdByName: 'Minh',
      createdAt: '2026-12-10T09:00:00.000Z',
      updatedAt: '2026-12-10T09:00:00.000Z',
    },
  ],
  nextCursor: null,
  counts: { pending: 1, snoozed: 0, accepted: 0, merged: 0, declined: 0, snoozeElapsed: 0 },
  projects: [{ id: PROJECT_ID, name: 'Website bán hàng ABC', visibility: 'org', status: 'active', canWrite: true }],
  seats: [],
  columns: [],
  cycles: [],
  openTasks: [],
  aiStatus: { available: false, reason: 'off', resetOn: null },
};

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={state.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;');
}

describe('Wave 17F Slice 3a: ProjectTriageVyPanel & i18n (Refs #8342)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.listData = SAMPLE_LIST;
  });

  it('renders @Vy triage assist and reply draft triggers in Vietnamese and English with >= 44px touch targets', () => {
    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTriageVyPanel orgSlug="demo-org" itemId={ITEM_ID} canApplyToForm />,
      ),
    );
    expect(viHtml).toContain('data-testid="project-triage-vy-panel"');
    expect(viHtml).toContain('data-testid="vy-triage-assist-trigger"');
    expect(viHtml).toContain('data-testid="vy-triage-reply-trigger"');
    expect(viHtml).toContain(escapeHtml(viMessages.projects.triage.vyIntake.assistBtn));
    expect(viHtml).toContain(escapeHtml(viMessages.projects.triage.vyIntake.replyBtn));
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectTriageVyPanel orgSlug="demo-org" itemId={ITEM_ID} canApplyToForm={false} />,
      ),
    );
    expect(enHtml).toContain(escapeHtml(en.projects.triage.vyIntake.assistBtn));
    expect(enHtml).toContain(escapeHtml(en.projects.triage.vyIntake.replyBtn));
  });

  it('mounts ProjectTriageVyPanel inside ProjectTriagePanel even when AI is off and for read-only viewers', () => {
    state.queryClient.setQueryData(
      ['orpc', 'projects', 'triage', 'list', { projectId: PROJECT_ID, statuses: ['pending'], limit: 100 }],
      {
        ...SAMPLE_LIST,
        projects: [{ ...SAMPLE_LIST.projects[0]!, canWrite: false }],
      },
    );
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectTriagePanel orgSlug="demo-org" projectId={PROJECT_ID} />),
    );
    expect(html).toContain('data-testid="project-triage-vy-panel"');
    expect(html).toContain(escapeHtml(viMessages.projects.triage.vyIntake.assistBtn));
    expect(html).toContain(escapeHtml(viMessages.projects.triage.vyIntake.replyBtn));
  });

  it('registers commands.projects.triage.vy_inputs and enforces a11y + no-em-dash invariants', () => {
    expect(en.commands.projects.triage.vy_inputs.length).toBeGreaterThan(0);
    expect(viMessages.commands.projects.triage.vy_inputs.length).toBeGreaterThan(0);

    const src = readFileSync(
      fileURLToPath(new URL('../src/components/projects/project-triage-vy-panel.tsx', import.meta.url)),
      'utf8',
    );
    expect(src).toContain('closeLabel={common(\'close\')}');
    expect(src).toContain('navigator.clipboard?.writeText');
    expect(src).toContain('role="status"');
    expect(src).not.toMatch(/\buppercase\b/);
    expect(src).not.toContain('shadow-lg');
    expect(src).not.toMatch(/[\u2013\u2014]/);
  });
});
