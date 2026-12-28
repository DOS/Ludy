// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Ly Autopilot Control Center UI (Wave 31-4, Refs #13377):
// - Pure helpers: metrics, rule partitioning, priority validation, role gating, regime labels, query filtering.
// - SSR renders in VI and EN: loading, empty, error, populated close pack with progressive disclosure,
//   locked-month & closed-year warnings, AI-off deterministic fallback vs AI-used brief vs budget-stop,
//   pending candidate rules (Approve/Reject, regime, VAT, costObject), active/disabled rules (Switch, priority,
//   delete, read-only viewer).
// - DESIGN.md 1.1 guardrails: zero "Hỏi Ly" / "Ask Ly" buttons, zero chat drawers, zero coworker chat switchers.
// - Accessibility & UX guardrails: >= 44px min-h-11 interactive controls, 1:1 en/vi parity, zero em dashes.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CloseAutopilotBriefOut,
  ExpenseCatRuleOut,
  FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  buildAutopilotMetrics,
  canManageAutopilotRole,
  canPrepareAutopilot,
  filterRulesByQuery,
  formatAutopilotRegimeLabel,
  isPeriodLockedOrClosed,
  partitionExpenseCatRules,
  ruleMatcherDisplay,
  sortAutopilotSteps,
  stepBadgeVariant,
  validateRulePriorityInput,
} from '../src/lib/ly-autopilot.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationKey: path,
            mutationFn: () => Promise.reject(new Error('not executed')),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ENTITY_ID, entities: [{ id: ENTITY_ID, kind: 'company' }] }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

const { AutopilotStepLink, LyAutopilotControlCenter } = await import(
  '../src/components/finance/ly-autopilot-control-center.tsx'
);
const { catalog } = await import('../src/i18n/runtime.ts');
const { COWORKERS } = await import('../src/i18n/brand.ts');

const ENTITY_ID = '0190a000-0000-7000-8000-0000000000e1';
const RULE_PENDING_ID = '0190a000-0000-7000-8000-000000000101';
const RULE_ACTIVE_ID = '0190a000-0000-7000-8000-000000000102';
const RULE_DISABLED_ID = '0190a000-0000-7000-8000-000000000103';
const PROPOSAL_ID = '0190a000-0000-7000-8000-000000000201';
const TODAY = new Date(2026, 11, 20);

const SAMPLE_PREVIEW: FinanceCloseAutopilotPreviewResult = {
  packVersion: 'v1',
  packKey: `close-autopilot:v1:${ENTITY_ID}:2026-11`,
  month: '2026-11',
  legalEntityId: ENTITY_ID,
  regime: 'tt133',
  currency: 'VND',
  periodLocked: false,
  yearClosed: false,
  lockedThrough: null,
  monthOver: true,
  totalSteps: 3,
  limit: 50,
  offset: 0,
  hasMore: false,
  readyToLock: false,
  canPrepare: true,
  summary: {
    actionNeededCount: 2,
    blockedCount: 0,
    draftEligibleCount: 2,
    pendingApprovalCount: 1,
    totalOpenItems: 4,
    totalEstimatedAmount: '12500000',
  },
  steps: [
    {
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 2,
      totalAmount: '8500000',
      currency: 'VND',
      accountCodes: ['6422', '331'],
      eligibleForDraft: true,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: 'Two monthly office rent entries are ready to draft.',
    },
    {
      key: 'depreciation_allocation',
      status: 'draft_prepared',
      count: 1,
      totalAmount: '4000000',
      currency: 'VND',
      accountCodes: ['6424', '2141'],
      eligibleForDraft: false,
      alreadyPreparedCount: 1,
      pendingProposalIds: [PROPOSAL_ID],
      blockerCode: null,
      details: 'Depreciation draft proposal awaits human approval.',
    },
    {
      key: 'bank_reconciliation',
      status: 'ready',
      count: 0,
      totalAmount: '0',
      currency: 'VND',
      accountCodes: ['1121'],
      eligibleForDraft: false,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: 'All bank lines matched.',
    },
  ],
};

const SAMPLE_RULES: ExpenseCatRuleOut[] = [
  {
    id: RULE_PENDING_ID,
    legalEntityId: ENTITY_ID,
    vendorPartyId: null,
    normalizedPayee: 'aws cloud',
    keyword: 'hosting',
    matchLabel: 'AWS Cloud hosting',
    regime: 'tt133',
    expenseAccountCode: '6422',
    vatRateCode: '10',
    costObject: { kind: 'project', code: 'PRJ-WEB' },
    status: 'pending_approval',
    priority: 50,
    evidenceCount: 3,
    sourceKind: 'correction_detected',
    sourceRefs: ['doc-1', 'doc-2', 'doc-3'],
    createdBy: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    disabledBy: null,
    disabledAt: null,
    createdAt: '2026-11-20T00:00:00Z',
    updatedAt: '2026-11-20T00:00:00Z',
  },
  {
    id: RULE_ACTIVE_ID,
    legalEntityId: ENTITY_ID,
    vendorPartyId: null,
    normalizedPayee: 'vnpt',
    keyword: 'internet',
    matchLabel: 'VNPT Internet',
    regime: 'tt99',
    expenseAccountCode: '6427',
    vatRateCode: '8',
    costObject: { kind: 'department', code: 'DEPT-OPS' },
    status: 'active',
    priority: 10,
    evidenceCount: 5,
    sourceKind: 'manual',
    sourceRefs: [],
    createdBy: null,
    approvedBy: 'user-1',
    approvedAt: '2026-11-10T00:00:00Z',
    rejectedBy: null,
    rejectedAt: null,
    disabledBy: null,
    disabledAt: null,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-10T00:00:00Z',
  },
  {
    id: RULE_DISABLED_ID,
    legalEntityId: ENTITY_ID,
    vendorPartyId: null,
    normalizedPayee: 'grab',
    keyword: 'taxi',
    matchLabel: 'Grab taxi',
    regime: 'ifrs_sme',
    expenseAccountCode: '6100',
    vatRateCode: null,
    costObject: null,
    status: 'disabled',
    priority: 100,
    evidenceCount: 2,
    sourceKind: 'correction_detected',
    sourceRefs: [],
    createdBy: null,
    approvedBy: 'user-1',
    approvedAt: '2026-11-05T00:00:00Z',
    rejectedBy: null,
    rejectedAt: null,
    disabledBy: 'user-1',
    disabledAt: '2026-11-15T00:00:00Z',
    createdAt: '2026-11-02T00:00:00Z',
    updatedAt: '2026-11-15T00:00:00Z',
  },
];

async function renderControlCenter(opts: {
  locale: 'vi' | 'en';
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  permissions?: readonly string[];
  preview?: FinanceCloseAutopilotPreviewResult | null;
  brief?: CloseAutopilotBriefOut | null;
  rules?: ExpenseCatRuleOut[] | null;
  aiMeter?: { aiOn: boolean; state: 'ok' | 'stop'; resetAt: string | null; percent: number | null };
  zeroAiCount?: number | null;
  initialInnerTab?: 'close' | 'rules';
}): Promise<string> {
  cache.current.clear();
  cache.current.setQueryData(['org', 'get'], {
    slug: 'demo',
    role: opts.role ?? 'owner',
    permissions: opts.permissions ?? [],
    localizationPack: 'vn',
    baseCurrency: 'VND',
  });
  if (opts.aiMeter) {
    cache.current.setQueryData(['ai', 'meter'], opts.aiMeter);
  }
  if (opts.preview) {
    cache.current.setQueryData(['financeCloseAutopilot', 'preview'], opts.preview);
  }
  if (opts.brief) {
    cache.current.setQueryData(['financeCloseAutopilot', 'brief'], opts.brief);
  }
  if (opts.rules) {
    cache.current.setQueryData(['financeExpenseCatRules', 'list'], opts.rules);
  }
  if (typeof opts.zeroAiCount === 'number') {
    cache.current.setQueryData(['financeIntake', 'efficiencySummary'], {
      zeroAiCount: opts.zeroAiCount,
    });
  }

  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={opts.locale} messages={catalog(opts.locale)} timeZone="Asia/Ho_Chi_Minh">
          <LyAutopilotControlCenter
            slug="demo"
            today={TODAY}
            initialInnerTab={opts.initialInnerTab ?? 'close'}
          />
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeyPaths(v as Record<string, unknown>, p));
    } else {
      out.push(p);
    }
  }
  return out.sort();
}

function collectLeafValues(obj: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafValues(v as Record<string, unknown>));
    } else if (typeof v === 'string') {
      out.push(v);
    }
  }
  return out;
}

beforeEach(() => cache.current?.clear());

describe('ly-autopilot pure helpers', () => {
  it('computes bounded metrics and partitions rules cleanly', () => {
    const metrics = buildAutopilotMetrics({
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      autoCategorizedCount: 19,
      aiAvailability: { status: 'ready', resetAt: null, percent: 42 },
    });
    expect(metrics.draftPacksPrepared).toBe(1);
    expect(metrics.draftEligibleSteps).toBe(2);
    expect(metrics.activeRulesCount).toBe(1);
    expect(metrics.disabledRulesCount).toBe(1);
    expect(metrics.pendingCandidatesCount).toBe(1);
    expect(metrics.autoCategorizedDraftsCount).toBe(19);
    expect(metrics.aiPercentUsed).toBe(42);

    const parts = partitionExpenseCatRules(SAMPLE_RULES);
    expect(parts.pending).toHaveLength(1);
    expect(parts.managed.map((r) => r.id)).toEqual([RULE_ACTIVE_ID, RULE_DISABLED_ID]);
  });

  it('validates rule priority integers within bounds', () => {
    expect(validateRulePriorityInput('1')).toEqual({ ok: true, value: 1 });
    expect(validateRulePriorityInput('10000')).toEqual({ ok: true, value: 10000 });
    expect(validateRulePriorityInput('0')).toEqual({ ok: false, error: 'range' });
    expect(validateRulePriorityInput('10001')).toEqual({ ok: false, error: 'range' });
    expect(validateRulePriorityInput('12.5')).toEqual({ ok: false, error: 'invalid' });
    expect(validateRulePriorityInput('abc')).toEqual({ ok: false, error: 'invalid' });
  });

  it('checks role gating, prepare permission, regime labels, lock state, sorting, and filtering', () => {
    expect(canManageAutopilotRole('owner')).toBe(true);
    expect(canManageAutopilotRole('admin')).toBe(true);
    expect(canManageAutopilotRole('member')).toBe(false);
    expect(canManageAutopilotRole('viewer')).toBe(false);
    expect(canPrepareAutopilot('owner')).toBe(true);
    expect(canPrepareAutopilot('admin')).toBe(true);
    expect(canPrepareAutopilot('member', [])).toBe(false);
    expect(canPrepareAutopilot('member', ['finance.vat.file'])).toBe(true);
    expect(canPrepareAutopilot('viewer', ['finance.vat.file'])).toBe(false);
    expect(formatAutopilotRegimeLabel('ifrs_sme')).toBe('IFRS for SMEs');
    expect(isPeriodLockedOrClosed({ periodLocked: true, yearClosed: false })).toBe(true);
    expect(stepBadgeVariant('draft_prepared')).toBe('proposal');
    expect(sortAutopilotSteps(SAMPLE_PREVIEW.steps).map((s) => s.key)).toEqual([
      'bank_reconciliation',
      'depreciation_allocation',
      'recurring_expenses',
    ]);
    expect(ruleMatcherDisplay(SAMPLE_RULES[0]!)).toBe('AWS Cloud hosting');
    expect(filterRulesByQuery(SAMPLE_RULES, 'PRJ-WEB').map((r) => r.id)).toEqual([RULE_PENDING_ID]);
  });
});

describe('LyAutopilotControlCenter SSR rendering', () => {
  it('renders loading skeleton safely with zero layout shift metrics', async () => {
    const html = await renderControlCenter({ locale: 'vi', preview: null, rules: null });
    expect(html).toContain('data-testid="ly-autopilot-metrics-strip"');
    expect(html).toContain('data-testid="ly-autopilot-close-skeleton"');
    expect(html).toContain('min-h-[104px]');
  });

  it('renders Auto-Close pack, unposted badge, progressive disclosure, and AI-off fallback in VI', async () => {
    const html = await renderControlCenter({
      locale: 'vi',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      aiMeter: { aiOn: false, state: 'ok', resetAt: null, percent: null },
      zeroAiCount: 12,
      brief: {
        ai: 'off',
        summary: 'Kỳ 2026-11 (TT133) còn 4 mục mở (12500000 VND).',
        topSteps: [{ stepKey: 'recurring_expenses', reason: '2 mục cần lập nháp.' }],
        fallback: true,
        tainted: false,
      },
    });
    expect(html).toContain('data-testid="ly-autopilot-unposted-badge"');
    expect(html).toContain('Chưa ghi sổ - cần duyệt');
    expect(html).toContain('Chuẩn bị bộ chứng từ nháp');
    expect(html).toContain('data-ai-state="off"');
    expect(html).toContain('AI tắt - theo quy tắc');
    expect(html).toContain('data-slot="disclosure-card"');
    expect(html).toContain('12.500.000');
    expect(html).toContain('min-h-11');
    // Zero "Hỏi Ly" / chat drawer violations (DESIGN.md 1.1).
    expect(html).not.toContain(`Hỏi ${COWORKERS.finance}`);
    expect(html).not.toContain(`Ask ${COWORKERS.finance}`);
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('disables prepare button and shows warning when month is locked or year is closed', async () => {
    const lockedHtml = await renderControlCenter({
      locale: 'en',
      preview: {
        ...SAMPLE_PREVIEW,
        periodLocked: true,
        lockedThrough: '2026-11-30',
      },
      rules: [],
    });
    expect(lockedHtml).toContain('data-testid="ly-autopilot-locked-warning"');
    expect(lockedHtml).toContain('Period is locked');
    expect(lockedHtml).toContain('2026-11-30');
    const prepareBtn = lockedHtml.match(/<button\b[^>]*data-testid="ly-autopilot-prepare-button"[^>]*>/)?.[0] ?? '';
    expect(prepareBtn).toContain('disabled=""');

    const closedHtml = await renderControlCenter({
      locale: 'vi',
      preview: { ...SAMPLE_PREVIEW, yearClosed: true },
      rules: [],
    });
    expect(closedHtml).toContain('Năm tài chính đã đóng sổ');
  });

  it('renders AI-used brief and budget-stop state cleanly', async () => {
    const usedHtml = await renderControlCenter({
      locale: 'en',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      aiMeter: { aiOn: true, state: 'ok', resetAt: null, percent: 35 },
      brief: {
        ai: 'used',
        summary: 'Focus on recurring expenses before lock review.',
        topSteps: [],
        fallback: false,
        tainted: true,
      },
    });
    expect(usedHtml).toContain('data-ai-state="used"');
    expect(usedHtml).toContain('Focus on recurring expenses before lock review.');
    expect(usedHtml).toContain('35%');

    const stopHtml = await renderControlCenter({
      locale: 'en',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      aiMeter: { aiOn: true, state: 'stop', resetAt: '2027-01-01T00:00:00Z', percent: 100 },
    });
    expect(stopHtml).toContain('data-ai-state="budget"');
    expect(stopHtml).toContain('Paused');
  });

  it('renders pending candidate rules and active/disabled rules with regime, VAT, and costObject', async () => {
    const html = await renderControlCenter({
      locale: 'vi',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      initialInnerTab: 'rules',
    });
    expect(html).toContain(`data-testid="ly-autopilot-candidate-rule-${RULE_PENDING_ID}"`);
    expect(html).toContain('AWS Cloud hosting');
    expect(html).toContain('PRJ-WEB');
    expect(html).toContain('VAT 10');
    expect(html).toContain('TT133');
    expect(html).toContain('TT99');
    expect(html).toContain('IFRS for SMEs');
    expect(html).toContain(`data-testid="ly-autopilot-approve-rule-${RULE_PENDING_ID}"`);
    expect(html).toContain(`data-testid="ly-autopilot-reject-rule-${RULE_PENDING_ID}"`);
    expect(html).toContain(`data-testid="ly-autopilot-toggle-rule-${RULE_ACTIVE_ID}"`);
    expect(html).toContain('data-testid="ly-autopilot-active-rules-mobile"');
    expect(html).not.toContain('Hỏi Ly');
    // Clickable metric tiles report aria-pressed="true" when the rules tab is active.
    const activeRulesTile = html.match(/<button\b[^>]*data-testid="ly-autopilot-metric-active-rules"[^>]*>/)?.[0] ?? '';
    const autoCatTile = html.match(/<button\b[^>]*data-testid="ly-autopilot-metric-auto-categorized"[^>]*>/)?.[0] ?? '';
    expect(activeRulesTile).toContain('aria-pressed="true"');
    expect(autoCatTile).toContain('aria-pressed="true"');
  });

  it('sets aria-pressed="false" on rules metric tiles when close tab is active', async () => {
    const html = await renderControlCenter({
      locale: 'vi',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      initialInnerTab: 'close',
    });
    const activeRulesTile = html.match(/<button\b[^>]*data-testid="ly-autopilot-metric-active-rules"[^>]*>/)?.[0] ?? '';
    const autoCatTile = html.match(/<button\b[^>]*data-testid="ly-autopilot-metric-auto-categorized"[^>]*>/)?.[0] ?? '';
    expect(activeRulesTile).toContain('aria-pressed="false"');
    expect(autoCatTile).toContain('aria-pressed="false"');
  });

  it('gates prepare button on entity-scoped preview.canPrepare (safe fallback to false when absent)', async () => {
    const deniedHtml = await renderControlCenter({
      locale: 'vi',
      role: 'member',
      permissions: ['finance.vat.file'],
      preview: { ...SAMPLE_PREVIEW, canPrepare: false },
      rules: [],
    });
    const deniedBtn = deniedHtml.match(/<button\b[^>]*data-testid="ly-autopilot-prepare-button"[^>]*>/)?.[0] ?? '';
    expect(deniedBtn).toContain('disabled=""');
    expect(deniedHtml).not.toContain('finance.vat.file');

    const absentPreview = { ...SAMPLE_PREVIEW } as Record<string, unknown>;
    delete absentPreview.canPrepare;
    const absentHtml = await renderControlCenter({
      locale: 'vi',
      role: 'owner',
      preview: absentPreview as FinanceCloseAutopilotPreviewResult,
      rules: [],
    });
    const absentBtn = absentHtml.match(/<button\b[^>]*data-testid="ly-autopilot-prepare-button"[^>]*>/)?.[0] ?? '';
    expect(absentBtn).toContain('disabled=""');

    const allowedHtml = await renderControlCenter({
      locale: 'vi',
      role: 'member',
      permissions: [],
      preview: { ...SAMPLE_PREVIEW, canPrepare: true },
      rules: [],
    });
    const allowedBtn = allowedHtml.match(/<button\b[^>]*data-testid="ly-autopilot-prepare-button"[^>]*>/)?.[0] ?? '';
    expect(allowedBtn).not.toContain('disabled=""');
  });

  it('hides stale cached AI brief when briefNeeded is false (ready, locked, or closed)', async () => {
    const staleSentinel = 'STALE_BRIEF_SENTINEL_13514';
    const staleBrief: CloseAutopilotBriefOut = {
      ai: 'used',
      summary: staleSentinel,
      topSteps: [],
      fallback: false,
      tainted: true,
    };

    const readyHtml = await renderControlCenter({
      locale: 'en',
      aiMeter: { aiOn: true, state: 'ok', resetAt: null, percent: 10 },
      preview: {
        ...SAMPLE_PREVIEW,
        readyToLock: true,
        summary: {
          actionNeededCount: 0,
          blockedCount: 0,
          draftEligibleCount: 0,
          pendingApprovalCount: 0,
          totalOpenItems: 0,
          totalEstimatedAmount: '0',
        },
        steps: [],
      },
      brief: staleBrief,
      rules: [],
    });
    expect(readyHtml).not.toContain(staleSentinel);
    expect(readyHtml).toContain('data-ai-state="quiet"');

    const lockedHtml = await renderControlCenter({
      locale: 'en',
      aiMeter: { aiOn: true, state: 'ok', resetAt: null, percent: 10 },
      preview: { ...SAMPLE_PREVIEW, periodLocked: true },
      brief: staleBrief,
      rules: [],
    });
    expect(lockedHtml).not.toContain(staleSentinel);
    expect(lockedHtml).toContain('Period 11/2026 (TT133) is locked');

    const closedHtml = await renderControlCenter({
      locale: 'vi',
      aiMeter: { aiOn: true, state: 'ok', resetAt: null, percent: 10 },
      preview: { ...SAMPLE_PREVIEW, yearClosed: true },
      brief: staleBrief,
      rules: [],
    });
    expect(closedHtml).not.toContain(staleSentinel);
    expect(closedHtml).toContain('Năm tài chính của kỳ 11/2026 (TT133) đã đóng sổ');
  });

  it('links cit_proposal step to the Books & Period CIT estimate tab instead of form-01-tndn', async () => {
    const root = createRootRoute({
      component: () => (
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AutopilotStepLink slug="demo" stepKey="cit_proposal" month="2026-11">
            {viMessages.lyAutopilot.steps.cit_proposal.link}
          </AutopilotStepLink>
        </IntlProvider>
      ),
    });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await router.load();
    const html = renderToString(<RouterProvider router={router} />);
    expect(html).toContain('href="/demo/accounting?tab=books"');
    expect(html).not.toContain('form-01-tndn');
    expect(html).toContain('Mở Dự toán thuế TNDN');
  });

  it('hides write controls for viewer role', async () => {
    const html = await renderControlCenter({
      locale: 'en',
      role: 'viewer',
      preview: SAMPLE_PREVIEW,
      rules: SAMPLE_RULES,
      initialInnerTab: 'rules',
    });
    expect(html).not.toContain(`data-testid="ly-autopilot-approve-rule-${RULE_PENDING_ID}"`);
    expect(html).not.toContain(`data-testid="ly-autopilot-delete-rule-${RULE_ACTIVE_ID}"`);
    expect(html).toContain('Only owners and admins can approve');
  });

  it('renders clean empty states for empty steps and zero rules', async () => {
    const html = await renderControlCenter({
      locale: 'vi',
      preview: {
        ...SAMPLE_PREVIEW,
        readyToLock: true,
        summary: {
          actionNeededCount: 0,
          blockedCount: 0,
          draftEligibleCount: 0,
          pendingApprovalCount: 0,
          totalOpenItems: 0,
          totalEstimatedAmount: '0',
        },
        steps: [],
      },
      rules: [],
      initialInnerTab: 'rules',
    });
    expect(html).toContain('Không có quy tắc nào chờ duyệt');
    expect(html).toContain('Chưa có quy tắc nào được duyệt');
  });

  it('omits step action links for not_applicable rows on Global regimes', async () => {
    const html = await renderControlCenter({
      locale: 'en',
      preview: {
        ...SAMPLE_PREVIEW,
        regime: 'ifrs_sme',
        currency: 'USD',
        steps: [
          {
            key: 'missing_invoices',
            status: 'not_applicable',
            count: 0,
            totalAmount: '0',
            currency: 'USD',
            accountCodes: [],
            eligibleForDraft: false,
            alreadyPreparedCount: 0,
            pendingProposalIds: [],
            blockerCode: null,
            details: 'Tax portal reconciliation applies to Vietnam books only.',
          },
        ],
      },
      rules: [],
    });
    expect(html).toContain('data-testid="ly-autopilot-step-missing_invoices"');
    expect(html).not.toContain('href="/demo/portal-invoices');
  });

  it('keeps 1:1 EN/VI i18n key parity, plain VI copy without PII jargon, and zero em dashes', () => {
    const enKeys = collectKeyPaths(en.lyAutopilot as unknown as Record<string, unknown>);
    const viKeys = collectKeyPaths(viMessages.lyAutopilot as unknown as Record<string, unknown>);
    expect(enKeys).toEqual(viKeys);
    expect(viMessages.lyAutopilot.metrics.aiMeteredHint).toBe('Tóm tắt AI từ số liệu ẩn danh');
    expect(viMessages.lyAutopilot.metrics.aiMeteredHint).not.toContain('PII');

    const leaves = [
      ...collectLeafValues(en.lyAutopilot as unknown as Record<string, unknown>),
      ...collectLeafValues(viMessages.lyAutopilot as unknown as Record<string, unknown>),
    ];
    for (const text of leaves) {
      expect(text).not.toContain('\u2014');
      expect(text).not.toMatch(/\bHỏi Ly\b|\bAsk Ly\b/i);
    }
  });
});
