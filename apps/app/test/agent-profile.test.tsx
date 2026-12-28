// SPDX-License-Identifier: AGPL-3.0-only
// Component & unit tests for AI Coworker 6-Section Employee Profile & Company Playbooks/SOP (#13441, Refs #13379).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfile } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { COWORKER_PLAYBOOK_PRESETS, normalizeAgentKey } from '../src/lib/agent-playbook-presets.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const routeParams = vi.hoisted(() => ({ slug: 'acme', agentKey: 'finance' }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: [...path, opts?.input ?? null], queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'queryKey') return (opts?: { input?: unknown }) => [...path, opts?.input ?? null];
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: routeParams.slug, agentKey: routeParams.agentKey }),
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: unknown } & Record<string, unknown>) => {
    let href = to;
    for (const [k, v] of Object.entries(params ?? {})) {
      href = href.replace(`$${k}`, v);
    }
    return (
      <a href={href} data-testid={rest['data-testid'] as string}>
        {children as never}
      </a>
    );
  },
}));

const { AgentProfilePage } = await import('../src/routes/agent-profile.tsx');

const BASE_PROFILE: AgentProfile = {
  aiOn: true,
  coworkerKey: 'finance',
  defaultName: 'Ly',
  displayName: 'Ly',
  primaryAgentId: '00000000-0000-7000-8000-000000000010',
  primaryModule: 'finance',
  meterModule: 'finance',
  modules: ['finance', 'hr'],
  reportsToCoordinator: true,
  owners: [{ userId: '00000000-0000-7000-8000-000000000001', displayName: 'Minh', email: 'minh@example.com' }],
  entitlementStatus: 'active',
  liveStatus: 'waiting_approval',
  stopState: 'running',
  pauseTarget: { scope: 'agent', target: '00000000-0000-7000-8000-000000000010', label: 'Ly' },
  canManage: true,
  canPause: true,
  canEditPlaybook: true,
  agents: [
    {
      id: '00000000-0000-7000-8000-000000000010',
      templateKey: 'finance.bookkeeper',
      displayName: 'Ly',
      status: 'active',
      maxRisk: 'R1',
      dailyRunCap: 100,
      runsToday: 12,
      positionId: '00000000-0000-7000-8000-000000000020',
      positionTitle: 'Bookkeeper',
      module: 'finance',
      roleKey: 'finance.bookkeeper',
      reportsToPositionId: null,
      reportsToName: null,
      leScope: ['*'],
    },
  ],
  killSwitches: [],
  scope: {
    modules: ['finance', 'hr'],
    legalEntities: [{ id: '00000000-0000-7000-8000-000000000030', name: 'Cong ty TNHH An' }],
    wholeOrgScope: true,
    dailyRunCap: 100,
    runsToday: 12,
    maxRisk: 'R1',
  },
  meter: {
    aiOn: true,
    state: 'ok',
    percent: 25,
    scope: 'org',
    resetAt: '2026-12-01T00:00:00.000Z',
  },
  budgets: [
    {
      id: '00000000-0000-7000-8000-000000000040',
      scope: 'org',
      target: '*',
      monthlyLimit: '1000000',
      warnPercent: 80,
      hardStop: true,
      spent: '250000',
      updatedAt: '2026-11-10T00:00:00.000Z',
      currency: 'VND',
    },
  ],
  playbook: {
    id: '00000000-0000-7000-8000-000000000050',
    coworkerKey: 'finance',
    title: 'SOP Ke toan SME',
    instructions: 'Kiem tra MST va hoa don GTGT truoc khi de xuat.',
    version: 2,
    updatedBy: '00000000-0000-7000-8000-000000000001',
    updatedByName: 'Minh',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-12T08:00:00.000Z',
  },
  routines: [],
  kpis: {
    pendingApprovalsCount: 3,
    runs7d: 14,
    runs30d: 48,
    proposalsDecided7d: 9,
    proposalsDecided30d: 31,
    tasksDone7d: 6,
    tasksDone30d: 22,
  },
  pendingProposals: [
    {
      id: '00000000-0000-7000-8000-000000000101',
      kind: 'finance.purchase',
      command: 'finance.purchase.record',
      title: 'Hoa don mua hang ABC',
      revision: 1,
      status: 'pending',
      legalEntityId: '00000000-0000-7000-8000-000000000030',
      createdAt: '2026-11-12T09:00:00.000Z',
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      duplicateOf: null,
      costObjectsCount: 1,
      signatureStatus: 'verified',
      singleApprovalOnly: false,
      canApprove: true,
      approvalBlockReason: 'ok',
      selfApproved: false,
      requestedByAgentName: 'Ly',
    },
    {
      id: '00000000-0000-7000-8000-000000000102',
      kind: 'finance.einvoice',
      command: 'finance.einvoice.issue',
      title: 'Phat hanh hoa don dien tu #12',
      revision: 1,
      status: 'pending',
      legalEntityId: '00000000-0000-7000-8000-000000000030',
      createdAt: '2026-11-12T09:15:00.000Z',
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      duplicateOf: null,
      costObjectsCount: 0,
      signatureStatus: null,
      singleApprovalOnly: true,
      canApprove: true,
      approvalBlockReason: 'ok',
      selfApproved: false,
      requestedByAgentName: 'Ly',
    },
    {
      id: '00000000-0000-7000-8000-000000000103',
      kind: 'finance.voucher',
      command: 'finance.voucher.record',
      title: 'Phieu chi nha cung cap XYZ',
      revision: 1,
      status: 'pending',
      legalEntityId: '00000000-0000-7000-8000-000000000030',
      createdAt: '2026-11-12T09:30:00.000Z',
      failedChecks: 0,
      warnChecks: 1,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      duplicateOf: null,
      costObjectsCount: 0,
      signatureStatus: null,
      singleApprovalOnly: false,
      canApprove: false,
      approvalBlockReason: 'four_eyes',
      selfApproved: false,
      requestedByAgentName: 'Ly',
    },
    {
      id: '00000000-0000-7000-8000-000000000104',
      kind: 'finance.journal_reversal',
      command: 'finance.journal.reverse',
      title: 'Dao but toan #88',
      revision: 1,
      status: 'pending',
      legalEntityId: '00000000-0000-7000-8000-000000000030',
      createdAt: '2026-11-12T09:40:00.000Z',
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      duplicateOf: null,
      costObjectsCount: 0,
      signatureStatus: null,
      singleApprovalOnly: false,
      canApprove: true,
      approvalBlockReason: 'ok',
      selfApproved: false,
      requestedByAgentName: 'Ly',
    },
    {
      id: '00000000-0000-7000-8000-000000000105',
      kind: 'hr.leave.note',
      command: 'hr.leave.approve',
      title: 'Duyet don nghi phep nhan vien A',
      revision: 1,
      status: 'pending',
      legalEntityId: '00000000-0000-7000-8000-000000000030',
      createdAt: '2026-11-12T09:50:00.000Z',
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      unclassifiedLines: 0,
      duplicateOf: null,
      costObjectsCount: 0,
      signatureStatus: null,
      singleApprovalOnly: false,
      canApprove: true,
      approvalBlockReason: 'ok',
      selfApproved: false,
      requestedByAgentName: 'Ly',
    },
  ],
  activity: [
    {
      id: 'step:1',
      category: 'step',
      kind: 'draft_prepared',
      status: 'completed',
      summary: 'Da doc hoa don va de xuat tai khoan 642',
      occurredAt: '2026-11-12T08:55:00.000Z',
      subjectType: 'proposal',
      subjectId: '00000000-0000-7000-8000-000000000101',
    },
    {
      id: 'playbook:1',
      category: 'playbook',
      kind: 'agent.playbook.upserted',
      status: 'completed',
      summary: 'Cap nhat quy chuan lam viec cho Ly (v2)',
      occurredAt: '2026-11-12T08:00:00.000Z',
      subjectType: 'kernel.agent_playbook',
      subjectId: '00000000-0000-7000-8000-000000000050',
    },
  ],
};

function renderProfile(profile: AgentProfile, locale: 'vi' | 'en' = 'vi', agentKey = profile.coworkerKey): string {
  routeParams.agentKey = agentKey;
  const qc = client.current;
  qc.clear();
  qc.setQueryData(['agents', 'profile', { coworkerKey: profile.coworkerKey }], profile);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <AgentProfilePage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('AgentProfilePage (#13441)', () => {
  beforeEach(() => {
    client.current.clear();
    routeParams.slug = 'acme';
    routeParams.agentKey = 'finance';
  });

  it('normalizes canonical coworker keys and friendly URL aliases', () => {
    expect(normalizeAgentKey('vy')).toBe('gm');
    expect(normalizeAgentKey('gm')).toBe('gm');
    expect(normalizeAgentKey('ly')).toBe('finance');
    expect(normalizeAgentKey('bookkeeper')).toBe('finance');
    expect(normalizeAgentKey('dy')).toBe('sales');
    expect(normalizeAgentKey('uy')).toBe('marketing');
    expect(normalizeAgentKey('ky')).toBe('analytics');
    expect(normalizeAgentKey('unknown-agent')).toBeNull();
  });

  it('renders all 6 sections for owner with Playbook editor, presets, budget details, and Vy/Chat CTAs without coworker chat drawers', () => {
    const html = renderProfile(BASE_PROFILE, 'vi');
    expect(html).toContain('profile-section-identity');
    expect(html).toContain('profile-section-guardrails');
    expect(html).toContain('profile-section-playbook');
    expect(html).toContain('profile-section-routines');
    expect(html).toContain('profile-section-kpis');
    expect(html).toContain('profile-section-activity');

    // Owner sees Playbook editor, presets, budget details, rename, and emergency pause.
    expect(html).toContain('playbook-editor-form');
    expect(html).toContain(`playbook-preset-${COWORKER_PLAYBOOK_PRESETS.finance[0]!.id}`);
    expect(html).toContain('playbook-guardrail-notice');
    expect(html).toContain('hướng dẫn phản hồi và bản nháp');
    expect(catalog('vi').agentProfile.playbook.subordinateNotice.length).toBeLessThanOrEqual(140);
    expect(catalog('en').agentProfile.playbook.subordinateNotice.length).toBeLessThanOrEqual(140);
    expect(html).toContain('profile-budget-details');
    expect(html).toContain('profile-rename-btn');
    expect(html).toContain('profile-emergency-pause');

    // DESIGN.md 1.1 & Owner 2026-12-27: Vy and Chat CTAs only; never "Hỏi Ly"/"Hỏi Uy"/"Hỏi Dy".
    expect(html).toContain('profile-cta-vy');
    expect(html).toContain('Mở trong Vy');
    expect(html).toContain('profile-cta-chat');
    expect(html).toContain('Mở trong Chat');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('Hỏi Dy');

    // Pending approvals respect financial-detail review, singleApprovalOnly, reversal/review exclusions, and four-eyes rules.
    expect(html).toContain('profile-review-detail-00000000-0000-7000-8000-000000000101');
    expect(html).not.toContain('profile-approve-00000000-0000-7000-8000-000000000101');
    expect(html).toContain('profile-review-detail-00000000-0000-7000-8000-000000000102');
    expect(html).not.toContain('profile-approve-00000000-0000-7000-8000-000000000102');
    expect(html).not.toContain('profile-approve-00000000-0000-7000-8000-000000000103');
    expect(html).toContain('profile-review-detail-00000000-0000-7000-8000-000000000104');
    expect(html).not.toContain('profile-approve-00000000-0000-7000-8000-000000000104');
    expect(html).toContain('profile-approve-00000000-0000-7000-8000-000000000105');
    expect(html).toContain('4 mắt');
    expect(html).toContain('ai-meter');
  });

  it('shows partial pause badge, kill-switch scope labels, and shared-scope warning for org/shared switches', () => {
    const partialProfile: AgentProfile = {
      ...BASE_PROFILE,
      liveStatus: 'active',
      stopState: 'partial',
      pauseTarget: { scope: 'module', target: 'hr', label: null },
      killSwitches: [
        {
          id: '00000000-0000-7000-8000-000000000201',
          scope: 'agent',
          target: '00000000-0000-7000-8000-000000000010',
          reason: 'Maintenance',
          engagedAt: '2026-11-12T09:50:00.000Z',
        },
        {
          id: '00000000-0000-7000-8000-000000000202',
          scope: 'module',
          target: 'messenger',
          reason: 'Chat pause',
          engagedAt: '2026-11-12T09:55:00.000Z',
        },
      ],
    };
    const html = renderProfile(partialProfile, 'vi');
    expect(html).toContain('profile-partial-pause-badge');
    expect(html).toContain('profile-emergency-pause');
    expect(html).toContain('profile-kill-switch-scope-00000000-0000-7000-8000-000000000201');
    expect(html).not.toContain('profile-kill-switch-shared-warn-00000000-0000-7000-8000-000000000201');
    expect(html).toContain('profile-kill-switch-scope-00000000-0000-7000-8000-000000000202');
    expect(html).toContain('profile-kill-switch-shared-warn-00000000-0000-7000-8000-000000000202');
  });

  it('renders read-only Playbook and hides owner/admin budgets & controls for normal members', () => {
    const memberProfile: AgentProfile = {
      ...BASE_PROFILE,
      canManage: false,
      canPause: false,
      canEditPlaybook: false,
      budgets: null,
    };
    const html = renderProfile(memberProfile, 'vi');
    expect(html).toContain('playbook-readonly');
    expect(html).toContain('SOP Ke toan SME');
    expect(html).not.toContain('playbook-editor-form');
    expect(html).not.toContain('profile-budget-details');
    expect(html).not.toContain('profile-rename-btn');
    expect(html).not.toContain('profile-emergency-pause');
  });

  it('stays fully functional and shows the AI-off notice when AI is disabled', () => {
    const aiOffProfile: AgentProfile = {
      ...BASE_PROFILE,
      aiOn: false,
      meter: { ...BASE_PROFILE.meter, aiOn: false },
    };
    const html = renderProfile(aiOffProfile, 'en');
    expect(html).toContain('profile-ai-off-banner');
    expect(html).toContain('profile-section-playbook');
    expect(html).toContain('profile-section-kpis');
    expect(html).toContain('Open in Vy');
    expect(html).toContain('Open in Chat');
  });

  it('renders a clean not-found view for an unknown agentKey', () => {
    routeParams.agentKey = 'does-not-exist';
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <AgentProfilePage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('AI coworker not found');
    expect(html).toContain('/acme/agents');
  });
});
