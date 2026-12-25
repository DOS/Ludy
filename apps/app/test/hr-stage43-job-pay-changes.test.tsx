// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-3 (#12520, docs/plan/payroll.md section 45): the job and pay change drawer (Vietnam and Global), its risk
// checks with AI off, the decisions with a second factor, the lifecycle timeline, the eSign handoff, the watch links, and
// vi/en parity with no coworker chat entry (#1210).
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrEmployee,
  type HrJobPayChangeBriefResult,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeView,
  type HrTimelineEvent,
  type HrTimelineResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const api = vi.hoisted(() => ({
  queries: {} as Record<string, (input: unknown) => unknown>,
  asked: [] as { path: string; input: unknown }[],
  create: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  cancel: vi.fn(),
  applyDue: vi.fn(),
  brief: vi.fn(),
  issue: vi.fn(),
  link: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  cache.current = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: async () => {
              const name = path.join('.');
              api.asked.push({ path: name, input: opts?.input });
              const answer = api.queries[name];
              if (!answer) throw new Error(`no answer for ${name}`);
              return answer(opts?.input);
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        jobPayChange: {
          create: api.create,
          approve: api.approve,
          reject: api.reject,
          cancel: api.cancel,
          applyDue: api.applyDue,
          brief: api.brief,
        },
        addendum: { issue: api.issue, esign: { link: api.link } },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => (e as { code?: unknown } | null)?.code === 'STEP_UP_REQUIRED',
    getCurrentOrg: () => 'acme',
  };
});

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: ({ onVerified, onCancel }: { onVerified: () => void; onCancel?: () => void }) =>
    createElement(
      'div',
      { 'data-testid': 'mock-step-up' },
      createElement('button', { type: 'button', 'data-testid': 'mock-step-up-verify', onClick: onVerified }, 'ok'),
      createElement('button', { type: 'button', 'data-testid': 'mock-step-up-cancel', onClick: onCancel }, 'no'),
    ),
}));

vi.mock('../src/components/hr-contract-sign-handoff.tsx', () => ({
  HrContractSignHandoff: ({
    source,
    canEdit,
    onCreated,
  }: {
    source: { addendum?: { id: string } | null };
    canEdit: boolean;
    onCreated?: (id: string) => void;
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'mock-sign-handoff',
        'data-addendum': source.addendum?.id,
        'data-can-edit': String(canEdit),
        onClick: () => onCreated?.('envelope-1'),
      },
      'sign',
    ),
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [k: string]: unknown;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': Boolean(checked),
      onClick: () => onCheckedChange?.(!checked),
      ...rest,
    }),
}));

vi.mock('@ludy/ui/components/sheet', () => {
  const part =
    (tag: string) =>
    ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      createElement(tag, rest, children);
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    SheetContent: part('section'),
    SheetHeader: part('header'),
    SheetTitle: part('h2'),
    SheetDescription: part('p'),
    SheetBody: part('div'),
    SheetFooter: part('footer'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrJobPayChangeDrawer, JOB_PAY_PREVIEW_DELAY_MS, addendumCanState, firstOfNextMonth, jobPayDraftInput } = await import(
  '../src/components/hr/hr-job-pay-change-drawer.tsx'
);
const { HrEmployeeLifecycleTimelinePanel, lifecycleCategories } = await import(
  '../src/components/hr/hr-employee-lifecycle-timeline.tsx'
);
const { HrJobPayChangeQueue } = await import('../src/components/hr/hr-job-pay-change-actions.tsx');
const { HR_TODAY_WATCH_HREFS, hrTodayWatchHref, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');
const { safeTodayItemPath } = await import('../src/lib/vy-today.ts');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY = '00000000-0000-7000-8000-000000000901';
const EMP = '00000000-0000-7000-8000-000000000101';
const BOSS = '00000000-0000-7000-8000-000000000102';
const CHANGE = '00000000-0000-7000-8000-000000000301';
const ADDENDUM = '00000000-0000-7000-8000-000000000401';
const EMPLOYMENT = '00000000-0000-7000-8000-000000000501';

const terms = {
  id: EMPLOYMENT,
  effectiveFrom: '2026-01-01',
  contractType: 'indefinite',
  payBasis: 'monthly',
  baseWage: '20000000',
  hourlyRate: null,
  pieceRate: null,
};
const EMPLOYEE = {
  id: EMP,
  legalEntityId: ENTITY,
  displayName: 'Nguyen Van An',
  departmentId: null,
  departmentName: null,
  homeLocationId: null,
  jobTitle: 'Engineer',
  status: 'active',
  endedOn: null,
  address: null,
  birthDate: null,
  erased: false,
  current: terms,
  employments: [terms],
} as unknown as HrEmployee;

const figure = (gross: string, net: string) => ({
  payBasis: 'monthly' as const,
  baseWage: gross,
  hourlyRate: null,
  pieceRate: null,
  gross,
  employeeDeductions: '100',
  taxWithholding: '50',
  net,
  employerStatutoryCost: '200',
  totalEmployerCost: gross,
});

function preview(pack: 'vn' | 'global', currency: string): HrJobPayChangePreviewResult {
  return {
    employeeId: EMP,
    legalEntityId: ENTITY,
    localizationPack: pack,
    currency,
    effectiveOn: '2027-01-15',
    payrollEffectiveMonth: '2027-01',
    isMidMonth: true,
    midMonthProRataDelta: '500',
    hasPayChange: true,
    requiresStepUpMfa: true,
    payDeltaPct: '10',
    before: figure('5000', '4000'),
    after: figure('6000', '4800'),
    deltas: {
      gross: '1000',
      employeeDeductions: '0',
      taxWithholding: '0',
      net: '800',
      employerStatutoryCost: '0',
      totalEmployerCost: '1000',
    },
    riskFindings: [],
  };
}

function briefOf(pack: 'vn' | 'global', overrides: Partial<HrJobPayChangeBriefResult> = {}): HrJobPayChangeBriefResult {
  const codes = [
    'mid_month_effective_date',
    ...(pack === 'vn' ? (['vn_bhxh_ceiling_or_min_wage'] as const) : []),
    'probation_or_contract_conflict',
    'reporting_hierarchy_risk',
    'large_compensation_delta',
  ] as const;
  return {
    changeId: null,
    localizationPack: pack,
    currency: pack === 'vn' ? 'VND' : 'USD',
    effectiveOn: '2027-01-15',
    payrollEffectiveMonth: '2027-01',
    checks: codes.map((code) => ({
      code,
      severity: code === 'large_compensation_delta' ? ('warn' as const) : ('info' as const),
      count: 0,
      llmCost: 0 as const,
      aliases: [],
      summaryVi: `vi ${code}`,
      summaryEn: `en ${code}`,
    })),
    summary: 'Deterministic summary',
    highlights: ['One highlight'],
    nextActions: ['One next step'],
    ai: { ok: false, reason: 'off' },
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function change(overrides: Partial<HrJobPayChangeView> = {}): HrJobPayChangeView {
  return {
    id: CHANGE,
    employeeId: EMP,
    legalEntityId: ENTITY,
    changeKind: 'raise',
    effectiveOn: '2099-01-01',
    status: 'pending_approval',
    currency: 'USD',
    previousJobTitle: 'Engineer',
    newJobTitle: null,
    previousDepartmentId: null,
    newDepartmentId: null,
    previousHomeLocationId: null,
    newHomeLocationId: null,
    previousManagerEmployeeId: null,
    newManagerEmployeeId: null,
    previousPayBasis: 'monthly',
    newPayBasis: null,
    previousBaseWage: '5000',
    newBaseWage: '6000',
    previousHourlyRate: null,
    newHourlyRate: null,
    previousPieceRate: null,
    newPieceRate: null,
    reasonCode: null,
    note: null,
    decisionNote: null,
    contractAddendumId: null,
    appliedEmploymentId: null,
    approvedBy: null,
    approvedAt: null,
    rejectedBy: null,
    rejectedAt: null,
    appliedBy: null,
    appliedAt: null,
    cancelledBy: null,
    cancelledAt: null,
    createdBy: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

function event(id: string, kind: HrTimelineEvent['kind'], overrides: Partial<HrTimelineEvent> = {}): HrTimelineEvent {
  return {
    id,
    kind,
    occurredOn: '2026-05-01',
    title: id,
    subtitle: null,
    status: 'recorded',
    refId: CHANGE,
    metadata: {},
    ...overrides,
  };
}

const dom = createScopedDomHarness();
const setValue = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function wait(ms = 15): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(ui: ReactNode, currency = 'USD'): Promise<FakeDomNode> {
  const body = dom.installScopedDom();
  const doc = globalThis.document as unknown as Record<string, unknown>;
  doc.oninput = null;
  doc.onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  dom.setMountedRoot(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{ui}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  await wait();
  return container;
}

const get = (root: FakeDomNode, id: string) => root.querySelector(`[data-testid="${id}"]`);
const must = (root: FakeDomNode, id: string): FakeDomNode => {
  const node = get(root, id);
  if (!node) throw new Error(`missing ${id}`);
  return node;
};
async function click(root: FakeDomNode, id: string): Promise<void> {
  await act(async () => {
    must(root, id).dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
  await wait();
}
async function type(root: FakeDomNode, id: string, value: string): Promise<void> {
  const node = must(root, id);
  await act(async () => {
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    setValue.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

const convertProbation = vi.fn();
const drawer = (props: { signEnabled?: boolean } = {}) => (
  <HrJobPayChangeDrawer
    employee={EMPLOYEE}
    departments={[]}
    employer={null}
    signEnabled={props.signEnabled ?? false}
    onConvertProbation={convertProbation}
    onClose={() => undefined}
  />
);
const settle = () => wait(JOB_PAY_PREVIEW_DELAY_MS + 60);

beforeEach(() => {
  setActiveLocale('en');
  cache.current.clear();
  api.asked.length = 0;
  api.queries = {
    'hr.jobPayChange.preview': () => preview('global', 'USD'),
    'hr.jobPayChange.brief': () => briefOf('global'),
    'hr.jobPayChange.list': () => ({ items: [] }),
  };
  for (const mock of [api.create, api.approve, api.reject, api.cancel, api.applyDue, api.brief, api.issue, api.link]) mock.mockReset();
});
afterEach(async () => {
  await dom.teardownScopedDom();
});

describe('what a draft sends', () => {
  const draft = {
    kind: 'raise' as const,
    effectiveOn: '2027-01-01',
    jobTitle: 'Engineer',
    departmentId: '',
    locationId: '',
    managerId: '',
    payBasis: 'monthly' as const,
    amount: '',
  };

  it('finds the first of next month across a year end', () => {
    expect(firstOfNextMonth('2026-12-25')).toBe('2027-01-01');
    expect(firstOfNextMonth('2026-01-31')).toBe('2026-02-01');
    expect(firstOfNextMonth('2026-09-01')).toBe('2026-10-01');
  });

  it('asks nothing until something changes, and keeps the amount an exact string', () => {
    expect(jobPayDraftInput(EMPLOYEE, draft, 'USD', 'en')).toBeNull();
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, amount: '0' }, 'USD', 'en')).toBeNull();
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, amount: '1.005' }, 'USD', 'en')).toBeNull();
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, amount: '6,000.10' }, 'USD', 'en')).toEqual({
      employeeId: EMP,
      changeKind: 'raise',
      effectiveOn: '2027-01-01',
      newPayBasis: 'monthly',
      newBaseWage: '6000.10',
    });
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, amount: '25.000.000' }, 'VND', 'vi')?.newBaseWage).toBe('25000000');
  });

  it('never sends a field of another kind of change', () => {
    const filled = { ...draft, jobTitle: 'Lead', managerId: BOSS, amount: '6000' };
    expect(jobPayDraftInput(EMPLOYEE, { ...filled, kind: 'title_change' }, 'USD', 'en')).toEqual({
      employeeId: EMP,
      changeKind: 'title_change',
      effectiveOn: '2027-01-01',
      newJobTitle: 'Lead',
    });
    expect(jobPayDraftInput(EMPLOYEE, { ...filled, kind: 'manager_change' }, 'USD', 'en')).toEqual({
      employeeId: EMP,
      changeKind: 'manager_change',
      effectiveOn: '2027-01-01',
      newManagerEmployeeId: BOSS,
    });
  });

  it('needs a rate with a new pay basis', () => {
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, payBasis: 'hourly' }, 'USD', 'en')).toBeNull();
    expect(jobPayDraftInput(EMPLOYEE, { ...draft, payBasis: 'hourly', amount: '30' }, 'USD', 'en')).toMatchObject({
      newPayBasis: 'hourly',
      newHourlyRate: '30',
    });
  });
});

describe('the drawer', () => {
  it('shows a Global before and after with no Vietnamese statutory line, and four checks', async () => {
    const root = await mount(drawer());
    expect(must(root, 'hr-job-pay-change-submit').getAttribute('disabled')).not.toBeNull();
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    const impact = must(root, 'hr-job-pay-change-impact');
    expect(impact.getAttribute('data-pack')).toBe('global');
    expect(impact.textContent).toContain('US$5,000.00');
    expect(impact.textContent).toContain('US$6,000.00');
    expect(impact.textContent).toContain('+US$1,000.00');
    expect(impact.textContent).toContain('January 2027');
    expect(get(root, 'hr-job-pay-change-mid-month')).toBeTruthy();
    expect(root.textContent).not.toMatch(/BHXH|BHYT|BHTN|PIT|VND|₫/);
    expect(get(root, 'hr-job-pay-change-check-vn_bhxh_ceiling_or_min_wage')).toBeNull();
    expect(must(root, 'hr-job-pay-change-check-large_compensation_delta').textContent).toContain('en large_compensation_delta');
    const ask = api.asked.find((item) => item.path === 'hr.jobPayChange.brief');
    expect(ask?.input).toMatchObject({ checksOnly: true });
    expect(api.brief).not.toHaveBeenCalled();
  });

  it('shows the Vietnamese lines and all five checks for a Vietnam org', async () => {
    setActiveLocale('vi');
    api.queries['hr.jobPayChange.preview'] = () => preview('vn', 'VND');
    api.queries['hr.jobPayChange.brief'] = () => briefOf('vn');
    const root = await mount(drawer(), 'VND');
    await type(root, 'hr-job-pay-change-amount', '25.000.000');
    await settle();
    const impact = must(root, 'hr-job-pay-change-impact');
    expect(impact.getAttribute('data-pack')).toBe('vn');
    expect(impact.textContent).toContain('BHXH');
    expect(get(root, 'hr-job-pay-change-impact-taxWithholding')).toBeTruthy();
    expect(must(root, 'hr-job-pay-change-checks').querySelectorAll('li')).toHaveLength(5);
  });

  it('compares rates, never months, when either side is paid by the piece', async () => {
    const piece = { ...figure('5', '5'), payBasis: 'piece_rate' as const, pieceRate: '5' };
    for (const before of [figure('5000', '4000'), { ...piece, pieceRate: '4' }]) {
      cache.current.clear();
      api.queries['hr.jobPayChange.preview'] = () => ({ ...preview('global', 'USD'), before, after: piece });
      const root = await mount(drawer());
      await type(root, 'hr-job-pay-change-amount', '6000');
      await settle();
      expect(get(root, 'hr-job-pay-change-impact')).toBeNull();
      expect(get(root, 'hr-job-pay-change-mid-month')).toBeNull();
      expect(must(root, 'hr-job-pay-change-rates').textContent).toContain('US$5.00 per piece');
      await dom.teardownScopedDom();
    }
  });

  it('writes an addendum only for pay it can state: dong per month', async () => {
    const vnd = preview('vn', 'VND');
    const hourly = { ...figure('0', '0'), payBasis: 'hourly' as const, hourlyRate: '50000' };
    const piece = { ...figure('0', '0'), payBasis: 'piece_rate' as const, pieceRate: '5000' };
    expect(addendumCanState(vnd)).toBe(true);
    expect(addendumCanState({ ...vnd, after: hourly })).toBe(false);
    expect(addendumCanState({ ...vnd, before: piece })).toBe(false);
    expect(addendumCanState(preview('global', 'USD'))).toBe(false);
    expect(addendumCanState({ ...preview('global', 'USD'), hasPayChange: false })).toBe(true);

    api.create.mockResolvedValue(change());
    const root = await mount(drawer());
    await click(root, 'hr-job-pay-change-addendum-check');
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    expect(get(root, 'hr-job-pay-change-addendum-why')).toBeTruthy();
    await click(root, 'hr-job-pay-change-submit');
    expect(api.create.mock.calls[0]![0]).not.toHaveProperty('createAddendumDraft');
  });

  it('shows the state someone else left after a refused decision', async () => {
    api.create.mockResolvedValue(change());
    api.approve.mockImplementation(async () => {
      api.queries['hr.jobPayChange.list'] = () => ({
        items: [change({ status: 'rejected', updatedAt: '2026-12-25T01:00:00.000Z' })],
      });
      throw new Error('already settled');
    });
    const root = await mount(drawer());
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    await click(root, 'hr-job-pay-change-submit');
    await click(root, 'hr-job-pay-change-approve');
    await wait();
    expect(must(root, 'hr-job-pay-change-result').textContent).toContain('Rejected');
    expect(get(root, 'hr-job-pay-change-approve')).toBeNull();
  });

  it('reads the preview once for a burst of typing', async () => {
    const root = await mount(drawer());
    await type(root, 'hr-job-pay-change-amount', '6');
    await type(root, 'hr-job-pay-change-amount', '60');
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    expect(api.asked.filter((item) => item.path === 'hr.jobPayChange.preview')).toHaveLength(1);
  });

  it('sends nothing on an older date while a new one is half typed', async () => {
    api.create.mockResolvedValue(change());
    const root = await mount(drawer());
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    expect(must(root, 'hr-job-pay-change-submit').getAttribute('disabled')).toBeNull();
    await type(root, 'hr-job-pay-change-date', '15/0');
    expect(must(root, 'hr-job-pay-change-submit').getAttribute('disabled')).not.toBeNull();
    await click(root, 'hr-job-pay-change-submit');
    expect(api.create).not.toHaveBeenCalled();
    await click(root, 'hr-job-pay-change-date-today');
    await settle();
    expect(must(root, 'hr-job-pay-change-submit').getAttribute('disabled')).toBeNull();
  });

  it('does not send a change a check blocks', async () => {
    const blocked = briefOf('global');
    blocked.checks[0]!.severity = 'block';
    api.queries['hr.jobPayChange.brief'] = () => blocked;
    const root = await mount(drawer());
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    expect(get(root, 'hr-job-pay-change-blocked')).toBeTruthy();
    await click(root, 'hr-job-pay-change-submit');
    expect(api.create).not.toHaveBeenCalled();
  });

  it('gives a brief written by code when AI is off, and says so', async () => {
    api.brief.mockResolvedValue(briefOf('global'));
    const root = await mount(drawer());
    await type(root, 'hr-job-pay-change-amount', '6000');
    await settle();
    await click(root, 'hr-job-pay-change-brief');
    const text = must(root, 'hr-job-pay-change-brief-result').textContent;
    expect(text).toContain('Deterministic summary');
    expect(text).toContain(enMessages.hrEmployees.jobPayChange.brief.byRules);
    expect(text).toContain(enMessages.hrEmployees.jobPayChange.brief.humanDecides);
  });

  it('creates once, then approves with a second factor and hands the addendum to eSign', async () => {
    api.create.mockResolvedValue(change({ contractAddendumId: ADDENDUM }));
    api.approve
      .mockRejectedValueOnce(Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce(change({ status: 'scheduled', contractAddendumId: ADDENDUM }));
    let addendumStatus = 'draft';
    api.queries['hr.addendum.list'] = () => [
      {
        id: ADDENDUM,
        employmentId: EMPLOYMENT,
        addendumNumber: 'PL-1',
        effectiveOn: '2099-01-01',
        status: addendumStatus,
        syncedEmploymentId: null,
        esignStatus: null,
      },
    ];
    api.issue.mockImplementation(async () => {
      addendumStatus = 'issued';
    });
    api.link.mockResolvedValue({});

    api.queries['hr.jobPayChange.preview'] = () => preview('vn', 'VND');
    const root = await mount(drawer({ signEnabled: true }), 'VND');
    await type(root, 'hr-job-pay-change-amount', '6000');
    await click(root, 'hr-job-pay-change-addendum-check');
    await settle();
    await act(async () => {
      const submit = must(root, 'hr-job-pay-change-submit');
      submit.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      submit.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await wait();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]![0]).toMatchObject({
      employeeId: EMP,
      changeKind: 'raise',
      newBaseWage: '6000',
      createAddendumDraft: true,
    });
    // Nothing to sign before the change is approved.
    expect(get(root, 'hr-job-pay-change-addendum-waiting')).toBeTruthy();
    expect(get(root, 'mock-sign-handoff')).toBeNull();

    await click(root, 'hr-job-pay-change-approve');
    expect(get(root, 'mock-step-up')).toBeTruthy();
    await click(root, 'mock-step-up-verify');
    expect(api.approve).toHaveBeenCalledTimes(2);
    expect(must(root, 'hr-job-pay-change-result').textContent).toContain('Scheduled');

    await click(root, 'hr-job-pay-change-addendum-issue');
    const sign = must(root, 'mock-sign-handoff');
    expect(sign.getAttribute('data-addendum')).toBe(ADDENDUM);
    expect(sign.getAttribute('data-can-edit')).toBe('true');
    await click(root, 'mock-sign-handoff');
    expect(api.link).toHaveBeenCalledWith({ addendumId: ADDENDUM, signEnvelopeId: 'envelope-1' });
  });
});

describe('the approval queue', () => {
  const queue = (status: 'pending_approval' | 'scheduled') => (
    <HrJobPayChangeQueue status={status} employees={[{ id: EMP, displayName: 'Nguyen Van An' }]} onOpenEmployee={() => undefined} />
  );

  it('rejects only with a reason', async () => {
    api.queries['hr.jobPayChange.list'] = () => ({ items: [change()] });
    api.reject.mockResolvedValue(change({ status: 'rejected' }));
    const root = await mount(queue('pending_approval'));
    expect(must(root, 'hr-job-pay-change-row').textContent).toContain('US$5,000.00 per month -> US$6,000.00 per month');
    expect(get(root, 'hr-job-pay-change-apply')).toBeNull();
    await click(root, 'hr-job-pay-change-reject');
    await click(root, 'hr-job-pay-change-confirm-btn');
    expect(api.reject).not.toHaveBeenCalled();
    await type(root, 'hr-job-pay-change-reason', 'Over budget');
    await click(root, 'hr-job-pay-change-confirm-btn');
    expect(api.reject).toHaveBeenCalledWith({ changeId: CHANGE, decisionNote: 'Over budget' });
  });

  it('shows the new manager, department and location before Approve', async () => {
    api.queries['hr.jobPayChange.list'] = () => ({
      items: [
        change({
          changeKind: 'transfer',
          newBaseWage: null,
          newManagerEmployeeId: BOSS,
          newDepartmentId: 'dep-new',
          previousDepartmentId: 'dep-old',
          newHomeLocationId: 'loc-gone',
        }),
      ],
    });
    api.queries['hr.payroll.employees.list'] = () => [{ id: BOSS, displayName: 'Tran Boss' }];
    api.queries['hr.departments.list'] = () => [
      { id: 'dep-old', name: 'Sales' },
      { id: 'dep-new', name: 'Delivery' },
    ];
    api.queries['hr.workLocations.list'] = () => ({ locations: [] });
    const root = await mount(queue('pending_approval'));
    await wait();
    expect(must(root, 'hr-job-pay-change-detail-manager').textContent).toContain('- -> Tran Boss');
    expect(must(root, 'hr-job-pay-change-detail-department').textContent).toContain('Sales -> Delivery');
    expect(must(root, 'hr-job-pay-change-detail-location').textContent).toContain(
      enMessages.hrEmployees.jobPayChange.unknownName,
    );
    expect(get(root, 'hr-job-pay-change-detail-pay')).toBeNull();
  });

  it('shows a pay line when a direct API request changes only the pay basis', async () => {
    api.queries['hr.jobPayChange.list'] = () => ({
      items: [
        change({
          changeKind: 'pay_adjustment',
          previousPayBasis: 'monthly',
          newPayBasis: 'hourly',
          previousBaseWage: '5000',
          newBaseWage: null,
          newHourlyRate: null,
        }),
      ],
    });
    const root = await mount(queue('pending_approval'));
    expect(must(root, 'hr-job-pay-change-detail-pay').textContent).toContain(
      `US$5,000.00 per month -> ${enMessages.hrEmployees.payBases.hourly}`,
    );
  });

  it('stops asking for a second factor when the person cancels it', async () => {
    api.queries['hr.jobPayChange.list'] = () => ({ items: [change()] });
    api.approve.mockRejectedValue(Object.assign(new Error('step up'), { code: 'STEP_UP_REQUIRED' }));
    const root = await mount(queue('pending_approval'));
    await click(root, 'hr-job-pay-change-approve');
    await click(root, 'mock-step-up-cancel');
    expect(get(root, 'mock-step-up')).toBeNull();
    expect(get(root, 'hr-job-pay-change-approve')).toBeTruthy();
    expect(api.approve).toHaveBeenCalledTimes(1);
  });

  it('reads the queue again when a decision is refused', async () => {
    let items = [change()];
    api.queries['hr.jobPayChange.list'] = () => ({ items });
    api.approve.mockImplementation(async () => {
      items = [];
      throw new Error('already settled');
    });
    const root = await mount(queue('pending_approval'));
    await click(root, 'hr-job-pay-change-approve');
    await wait();
    expect(get(root, 'hr-job-pay-change-row')).toBeNull();
    expect(get(root, 'hr-job-pay-changes-pending-empty')).toBeTruthy();
  });

  it('applies a due change, and offers only cancel before the date', async () => {
    api.queries['hr.jobPayChange.list'] = () => ({ items: [change({ status: 'scheduled', effectiveOn: vietnamToday() })] });
    api.applyDue.mockResolvedValue({ appliedCount: 1 });
    let root = await mount(queue('scheduled'));
    expect(get(root, 'hr-job-pay-change-approve')).toBeNull();
    await click(root, 'hr-job-pay-change-apply');
    expect(api.applyDue).toHaveBeenCalledWith({ changeId: CHANGE });
    await dom.teardownScopedDom();

    cache.current.clear();
    api.queries['hr.jobPayChange.list'] = () => ({ items: [change({ status: 'scheduled' })] });
    api.cancel.mockResolvedValue(change({ status: 'cancelled' }));
    root = await mount(queue('scheduled'));
    expect(get(root, 'hr-job-pay-change-apply')).toBeNull();
    await click(root, 'hr-job-pay-change-cancel');
    await click(root, 'hr-job-pay-change-confirm-btn');
    expect(api.cancel).toHaveBeenCalledWith({ changeId: CHANGE });
  });
});

describe('the lifecycle timeline', () => {
  const timeline = (salaryVisible: boolean): HrTimelineResult => ({
    employeeId: EMP,
    currency: 'USD',
    salaryVisible,
    events: [
      event('hire', 'employment_started', { metadata: { contractType: 'indefinite', baseWage: '4321' } }),
      event('review', 'probation_reviewed', { metadata: { decision: 'pass' } }),
      event('award', 'recognition_discipline'),
      event('raise', 'job_pay_change', {
        status: 'applied',
        metadata: { changeKind: 'raise', previousPayRate: '4321', newPayRate: '5432', currency: 'USD' },
      }),
      event('next', 'job_pay_change', {
        status: 'scheduled',
        occurredOn: '2099-01-01',
        metadata: { changeKind: 'promotion', newTitle: 'Lead', previousTitle: 'Engineer', currency: 'USD' },
      }),
    ],
  });
  const panel = <HrEmployeeLifecycleTimelinePanel employee={EMPLOYEE} employer={null} signEnabled={false} />;

  it('puts changes ahead on top and filters the rest by category', async () => {
    api.queries['hr.timeline.get'] = () => timeline(true);
    const root = await mount(panel);
    expect(must(root, 'hr-lifecycle-upcoming').textContent).toContain('Engineer -> Lead');
    expect(root.querySelectorAll('[data-testid="hr-lifecycle-row"]')).toHaveLength(4);
    expect(must(root, 'hr-lifecycle-list').textContent).toContain('US$4,321.00 -> US$5,432.00');
    await click(root, 'hr-lifecycle-filter-recognition');
    expect(root.querySelectorAll('[data-testid="hr-lifecycle-row"]')).toHaveLength(1);
    expect(must(root, 'hr-lifecycle-filter-recognition').getAttribute('aria-pressed')).toBe('true');
    // The filter is for the history: what is still ahead stays in view.
    expect(get(root, 'hr-lifecycle-upcoming')).toBeTruthy();
  });

  it('draws no amount for a viewer without pay access, even when an event carries one', async () => {
    api.queries['hr.timeline.get'] = () => timeline(false);
    const root = await mount(panel);
    expect(root.querySelectorAll('[data-testid="hr-lifecycle-row"]')).toHaveLength(4);
    expect(root.textContent).not.toMatch(/4,?321|5,?432|\$/);
  });

  it('offers a decision only once the full request is read', async () => {
    api.queries['hr.timeline.get'] = () => timeline(false);
    let root = await mount(panel);
    expect(get(root, 'hr-job-pay-change-cancel')).toBeNull();
    await dom.teardownScopedDom();
    cache.current.clear();
    api.queries['hr.jobPayChange.list'] = () => ({ items: [change({ status: 'scheduled', newJobTitle: 'Lead' })] });
    root = await mount(panel);
    await wait();
    expect(get(root, 'hr-job-pay-change-cancel')).toBeTruthy();
    expect(get(root, 'hr-job-pay-change-detail-title')).toBeTruthy();
    expect(get(root, 'hr-job-pay-change-detail-pay')).toBeNull();
  });

  it('files a change with an addendum under contracts too', () => {
    expect(lifecycleCategories({ kind: 'job_pay_change', metadata: { contractAddendumId: ADDENDUM } })).toEqual(['job_pay', 'contracts']);
    expect(lifecycleCategories({ kind: 'job_pay_change', metadata: {} })).toEqual(['job_pay']);
    expect(lifecycleCategories({ kind: 'offboarding', metadata: {} })).toEqual(['probation']);
  });
});

describe('watch links, copy and accessibility', () => {
  it('opens each watch where it is settled, and leaves other items alone', () => {
    for (const [id, href] of Object.entries(HR_TODAY_WATCH_HREFS)) {
      expect(safeHrHref(href)).toBe(href);
      expect(hrTodayWatchHref(id)).toBe(href);
      const item: Pick<TodayItem, 'app' | 'id' | 'href'> = { app: 'hr', id, href: '/hr/employees' };
      expect(safeTodayItemPath('acme', item)).toContain(href);
    }
    expect(hrTodayWatchHref('constructor')).toBeNull();
    expect(hrTodayWatchHref('probation-ending')).toBeNull();
  });

  it('has the same keys in both languages and offers no coworker chat (#1210)', () => {
    const leaves = (value: unknown, path = ''): [string, string][] =>
      typeof value === 'string'
        ? [[path, value]]
        : Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leaves(child, `${path}.${key}`));
    for (const pick of [
      (m: typeof enMessages) => m.hrEmployees.jobPayChange,
      (m: typeof enMessages) => m.hrEmployees.timeline,
    ]) {
      const en = leaves(pick(enMessages));
      const viLeaves = leaves(pick(viMessages as unknown as typeof enMessages));
      expect(viLeaves.map(([key]) => key)).toEqual(en.map(([key]) => key));
      for (const [key, text] of [...en, ...viLeaves]) {
        expect(text, key).not.toMatch(/h[oỏ]i ly|ask ly|tr[oợ] l[yý]|assistant|chatbot/i);
        expect(text, key).not.toMatch(/[\u2014\u2013]/);
      }
    }

    // #12651: scheduled approval confirmation must clearly instruct manual application before payroll approval
    expect(viMessages.hrEmployees.jobPayChange.result.scheduled).toMatch(/Áp dụng thay đổi đến hạn|áp dụng/);
    expect(viMessages.hrEmployees.jobPayChange.result.scheduled).toMatch(/bảng lương/);
    expect(viMessages.hrEmployees.jobPayChange.done.scheduled).toMatch(/Áp dụng thay đổi đến hạn|áp dụng/);
    expect(enMessages.hrEmployees.jobPayChange.result.scheduled).toMatch(/apply/i);
    expect(enMessages.hrEmployees.jobPayChange.result.scheduled).toMatch(/payroll/i);
    expect(enMessages.hrEmployees.jobPayChange.done.scheduled).toMatch(/apply/i);
  });

  it('hard-codes no currency and keeps every button at 44 px', () => {
    for (const file of ['hr-job-pay-change-actions', 'hr-job-pay-change-drawer', 'hr-employee-lifecycle-timeline']) {
      const source = readFileSync(new URL(`../src/components/hr/${file}.tsx`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/['"`]VND['"`]|parseFloat|₫/);
      for (const button of source.match(/<Button\b[\s\S]*?\n\s*>/g) ?? []) {
        expect(button, file).toMatch(/className=(\{TARGET\}|"min-h-11")/);
      }
    }
  });
});
