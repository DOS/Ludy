// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-5 (#12707, docs/plan/payroll.md Section 46): Web side of the cross-channel
// verification contract for Wave 2 Leave Calendar.
// Pins exact server watch IDs and deep-link hrefs against modules/hr/src/today.ts and
// apps/app/src/routes/hr-attendance.tsx, locks vi/en i18n parity and zero em/en dashes,
// enforces accented + unaccented #1210 Vy-only guard, verifies Global (ludy.so) BHXH
// suppression across both HrLeaveRequestDrawer and hr-my.tsx, verifies peer privacy, and
// locks sanitized RFC 5545 .ics export with zero reason/medical/BHXH/PII leakage.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  useContext,
  type ReactElement,
  type ReactNode,
} from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrSelfLeavePreviewResult,
  HrTeamLeaveCalendarEntry,
  HrTeamLeaveCalendarReadResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { safeHrHref } from '../src/lib/vy-hr-watches.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  calls: [] as Array<{ route: string; input: unknown }>,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode; [k: string]: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: state.currentOrg ?? 'demo-org' }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => state.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    state.currentOrg = slug;
  },
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  SheetContent: ({
    children,
    closeLabel: _closeLabel,
    side: _side,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    side?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

const PopoverMockCtx = createContext<{
  open: boolean;
  onOpenChange?: (next: boolean) => void;
}>({ open: false });

vi.mock('@ludy/ui/components/popover', () => ({
  Popover: ({
    open = false,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) => (
    <PopoverMockCtx.Provider value={{ open, ...(onOpenChange ? { onOpenChange } : {}) }}>
      <div>{children}</div>
    </PopoverMockCtx.Provider>
  ),
  PopoverTrigger: ({
    render,
    children,
    onClick,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: () => void;
  }) => {
    const ctx = useContext(PopoverMockCtx);
    const handleClick = () => {
      onClick?.();
      ctx.onOpenChange?.(!ctx.open);
    };
    if (render) {
      return cloneElement(render, { onClick: handleClick }, children);
    }
    return (
      <button type="button" onClick={handleClick}>
        {children}
      </button>
    );
  },
  PopoverContent: ({
    children,
    align: _align,
    ...rest
  }: {
    children?: ReactNode;
    align?: string;
    [k: string]: unknown;
  }) => {
    const ctx = useContext(PopoverMockCtx);
    return ctx.open ? (
      <div role="dialog" {...rest}>
        {children}
      </div>
    ) : null;
  },
  PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h4 {...rest}>{children}</h4>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });

  const invokeMutation = (route: string, input: unknown) => {
    state.calls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };

  const node = (path: string[]): unknown =>
    new Proxy((input?: unknown) => invokeMutation(path.join('.'), input), {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const input = opts?.input ?? {};
            return {
              queryKey: [...path, input],
              queryFn: () => {
                state.calls.push({ route, input });
                const handler = state.queryHandlers.get(route);
                if (handler) return handler(input);
                return Promise.reject(new Error(`no mock for ${route}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => state.currentOrg,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  buildLeaveCalendarIcs,
  nextLocalDateIso,
} = await import('../src/components/hr/hr-leave-calendar-ics.ts');
const { HrLeaveRequestDrawer } = await import('../src/components/hr/HrLeaveRequestDrawer.tsx');
const {
  HrTeamLeaveCalendarPanel,
  filterLeaveCalendarEntries,
  resolveLeaveCalendarDeepLink,
} = await import('../src/components/hr/HrTeamLeaveCalendarPanel.tsx');

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const readRepo = (relPath: string) => readFileSync(join(REPO_ROOT, relPath), 'utf8');

const VY_ONLY = /[Hh][oỏ]i\s+Ly|Ask\s+Ly|tr[oợ]\s+l[yý]\s+Ly|chatbot/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;
const VN_BHXH_TERMS = /\bBHXH\b|bảo hiểm xã hội|social insurance/i;
const UTF8_ENCODER = new TextEncoder();

const WATCHES = [
  {
    id: 'hr-leave-overlap-risk',
    titleKey: 'leaveOverlapRisk',
    href: '/hr/attendance?tab=approvals&view=leave-calendar',
    deepLink: { viewLeaveCalendar: true, filterOverdue: false },
  },
  {
    id: 'hr-leave-pending-overdue',
    titleKey: 'leavePendingOverdue',
    href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
    deepLink: { viewLeaveCalendar: true, filterOverdue: true },
  },
] as const;

const STAGE_44_WEB_FILES = [
  'apps/app/src/components/hr/HrLeaveRequestDrawer.tsx',
  'apps/app/src/components/hr/HrTeamLeaveCalendarPanel.tsx',
  'apps/app/src/components/hr/hr-leave-calendar-ics.ts',
] as const;

const ORG_LE_ID = '00000000-0000-7000-8000-000000000001';
const DEPT_ENG_ID = '00000000-0000-7000-8000-000000000010';
const LOC_HCM_ID = '00000000-0000-7000-8000-000000000020';
const EMP_1_ID = '00000000-0000-7000-8000-000000000101';
const EMP_2_ID = '00000000-0000-7000-8000-000000000102';
const EMP_3_ID = '00000000-0000-7000-8000-000000000103';
const REQ_1_ID = '00000000-0000-7000-8000-000000000201';
const REQ_2_ID = '00000000-0000-7000-8000-000000000202';
const REQ_3_ID = '00000000-0000-7000-8000-000000000203';
const REQ_4_ID = '00000000-0000-7000-8000-000000000204';

function leaves(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, path === '' ? key : `${path}.${key}`),
  );
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)(?:,\s*plural,)?/g)]
    .map((match) => match[1] ?? '')
    .filter((name) => name.length > 0)
    .sort();
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    indexes.push(pos);
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return indexes;
}

function makePreview(overrides: Partial<HrSelfLeavePreviewResult> = {}): HrSelfLeavePreviewResult {
  return {
    startOn: '2026-06-10',
    endOn: '2026-06-10',
    kind: 'annual_leave',
    requestedDays: '1',
    effectiveWorkdays: 1,
    excludedHolidayCount: 0,
    compensatoryWorkdayCount: 0,
    holidaysInRange: [],
    balancePreview: {
      beforeDays: '10',
      afterDays: '9',
      carryoverUsedDays: '0',
      compOffBeforeHours: '0',
      compOffAfterHours: '0',
      exceedsBalance: false,
    },
    teamOverlap: {
      departmentId: DEPT_ENG_ID,
      departmentName: 'Engineering',
      activeHeadcount: 5,
      overlappingCount: 0,
      coveragePctBefore: 100,
      coveragePctAfter: 80,
      riskLevel: 'normal',
      overlappingMembers: [],
    },
    payrollImpact: {
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'paid_no_deduction',
      estimatedDeductionAmount: null,
      dailyRateBasis: null,
      attendanceBonusAtRisk: false,
      noteCode: 'paid_leave_no_deduction',
    },
    ...overrides,
  };
}

function makeEntry(overrides: Partial<HrTeamLeaveCalendarEntry> = {}): HrTeamLeaveCalendarEntry {
  return {
    id: REQ_1_ID,
    source: 'leave',
    legalEntityId: ORG_LE_ID,
    employeeId: EMP_1_ID,
    employeeName: 'Nguyen Van An',
    departmentId: DEPT_ENG_ID,
    departmentName: 'Engineering',
    workLocationId: LOC_HCM_ID,
    startOn: '2026-06-10',
    endOn: '2026-06-11',
    days: '2',
    status: 'approved',
    isSelf: false,
    kind: 'annual_leave',
    reason: null,
    canAct: false,
    canApprove: false,
    canReject: false,
    canCancel: false,
    approvalStage: null,
    isSelfBlocked: false,
    coverageBeforePct: null,
    coverageAfterPct: null,
    teammateOverlaps: [],
    ...overrides,
  };
}

beforeEach(() => {
  state.client.clear();
  state.currentOrg = 'demo-org';
  state.calls.length = 0;
  state.queryHandlers.clear();
  state.mutationHandlers.clear();
});

describe('Stage 44 S44-5: web cross-channel contract (#12707)', () => {
  it('pins exact server watch IDs and deep-link hrefs against today.ts and hr-attendance.tsx', () => {
    const todaySource = readRepo('modules/hr/src/today.ts');
    const attendanceRouteSource = readRepo('apps/app/src/routes/hr-attendance.tsx');

    for (const watch of WATCHES) {
      // Both HR admin (hrTodayItems) and L1 manager / delegate (hrTodayItemsForL1Manager) emit the exact watch.
      const positions = findAllOccurrences(todaySource, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} emissions in today.ts`).toBe(2);

      for (const pos of positions) {
        const block = todaySource.slice(pos, todaySource.indexOf('});', pos));
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(`href: '${watch.href}'`);
        // Content-free contract: watch block never embeds employee names, reasons, or salary fields.
        expect(block, `${watch.id} content-free`).not.toMatch(
          /employeeName|fullName|reason|salary|baseWage|bhxh/i,
        );
      }

      // Safe HR href validator accepts the server href verbatim.
      expect(safeHrHref(watch.href), watch.id).toBe(watch.href);

      // Deep-link parser extracts exact calendar view and overdue filter flags.
      const search = watch.href.slice(watch.href.indexOf('?'));
      expect(resolveLeaveCalendarDeepLink(search), watch.id).toEqual(watch.deepLink);
    }

    // Non-matching search params never activate leave calendar deep-link or overdue filter.
    expect(resolveLeaveCalendarDeepLink('?tab=attendance')).toEqual({
      viewLeaveCalendar: false,
      filterOverdue: false,
    });
    expect(resolveLeaveCalendarDeepLink('?view=leave-calendar')).toEqual({
      viewLeaveCalendar: true,
      filterOverdue: false,
    });

    // hr-attendance.tsx wires deep-link params to the approvals tab and both admin + L1/member panel mounts.
    expect(attendanceRouteSource).toContain('resolveLeaveCalendarDeepLink');
    expect(attendanceRouteSource).toContain("qs.get('view') === 'leave-calendar'");
    expect(attendanceRouteSource).toContain(
      "initialFilter={leaveCalendarDeepLink.filterOverdue ? 'overdue' : 'all'}",
    );
    expect(attendanceRouteSource).toContain(
      'highlightArrival={leaveCalendarDeepLink.viewLeaveCalendar}',
    );
    expect(
      findAllOccurrences(attendanceRouteSource, '<HrTeamLeaveCalendarPanel').length,
      'admin and L1/member HrTeamLeaveCalendarPanel mounts',
    ).toBe(2);

    // Overdue filter excludes approved rows and sorts urgent (<= 3d) pending entries first.
    const urgentPending = makeEntry({
      id: REQ_2_ID,
      status: 'pending_l1',
      startOn: '2026-06-11',
      endOn: '2026-06-11',
    });
    const laterPending = makeEntry({
      id: REQ_3_ID,
      status: 'pending_final',
      startOn: '2026-06-25',
      endOn: '2026-06-26',
    });
    const approved = makeEntry({
      id: REQ_1_ID,
      status: 'approved',
      startOn: '2026-06-10',
      endOn: '2026-06-10',
    });
    const filteredOverdue = filterLeaveCalendarEntries(
      [approved, laterPending, urgentPending],
      'overdue',
      '2026-06-10',
    );
    expect(filteredOverdue.map((e) => e.id)).toEqual([REQ_2_ID, REQ_3_ID]);
  });

  it('maintains vi/en i18n parity and zero em/en dashes across Stage 44 watches, calendar, drawer, and kindsGlobal', () => {
    // 1. Server watch titles in today.items.hr
    for (const { titleKey } of WATCHES) {
      const enTitle = leaves(enMessages).filter(([path]) => path.endsWith(`.${titleKey}`));
      const viTitle = leaves(viMessages).filter(([path]) => path.endsWith(`.${titleKey}`));
      expect(enTitle, `${titleKey}:en`).toHaveLength(1);
      expect(viTitle, `${titleKey}:vi`).toHaveLength(1);
      expect(viTitle[0]![0], `${titleKey} path`).toBe(enTitle[0]![0]);
      expect(viTitle[0]![1], `${titleKey} translated`).not.toBe(enTitle[0]![1]);
      for (const [path, text] of [...enTitle, ...viTitle]) {
        expect(text, path).toContain('{count, plural,');
        expect(text, `${path} dash`).not.toMatch(EM_OR_EN_DASH);
        expect(text, `${path} vy-only`).not.toMatch(VY_ONLY);
      }
    }

    // 2. Full hrTeam.leaveCalendar tree (calendar, popover, Ly checks/brief, 1-click drawer)
    const enCalLeaves = leaves(enMessages.hrTeam.leaveCalendar);
    const viCalLeaves = leaves(viMessages.hrTeam.leaveCalendar);
    const enCalMap = new Map(enCalLeaves);
    const viCalMap = new Map(viCalLeaves);
    expect(enCalLeaves.length).toBeGreaterThan(50);
    expect([...viCalMap.keys()].sort()).toEqual([...enCalMap.keys()].sort());

    for (const [key, enText] of enCalLeaves) {
      const viText = viCalMap.get(key) ?? '';
      expect(enText.trim().length, `hrTeam.leaveCalendar.${key}:en`).toBeGreaterThan(0);
      expect(viText.trim().length, `hrTeam.leaveCalendar.${key}:vi`).toBeGreaterThan(0);
      expect(extractPlaceholders(viText), `hrTeam.leaveCalendar.${key} placeholders`).toEqual(
        extractPlaceholders(enText),
      );
      expect(enText, `hrTeam.leaveCalendar.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
      expect(viText, `hrTeam.leaveCalendar.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
    }

    // 3. hrMy.leave.kindsGlobal + openDrawerBtn parity and zero BHXH terminology in kindsGlobal
    const enGlobalLeaves = leaves(enMessages.hrMy.leave.kindsGlobal);
    const viGlobalLeaves = leaves(viMessages.hrMy.leave.kindsGlobal);
    expect(viGlobalLeaves.map(([k]) => k).sort()).toEqual(enGlobalLeaves.map(([k]) => k).sort());
    for (const [k, text] of [...enGlobalLeaves, ...viGlobalLeaves]) {
      expect(text.trim().length, `kindsGlobal.${k}`).toBeGreaterThan(0);
      expect(text, `kindsGlobal.${k} no BHXH`).not.toMatch(VN_BHXH_TERMS);
      expect(text, `kindsGlobal.${k} dash`).not.toMatch(EM_OR_EN_DASH);
    }
    expect(enMessages.hrMy.leave.openDrawerBtn.trim().length).toBeGreaterThan(0);
    expect(viMessages.hrMy.leave.openDrawerBtn.trim().length).toBeGreaterThan(0);
    expect(enMessages.hrMy.leave.openDrawerBtn).not.toMatch(EM_OR_EN_DASH);
    expect(viMessages.hrMy.leave.openDrawerBtn).not.toMatch(EM_OR_EN_DASH);

    // 4. Zero Unicode em/en dashes across Stage 44 Web source files
    for (const relPath of STAGE_44_WEB_FILES) {
      expect(readRepo(relPath), `${relPath} dash`).not.toMatch(EM_OR_EN_DASH);
    }
  });

  it('enforces accented and unaccented #1210 Vy-only guard across Web sources and copy', () => {
    for (const phrase of [
      'Hỏi Ly',
      'Hoi Ly',
      'hỏi Ly',
      'Hỏi  Ly',
      'Ask Ly',
      'trợ lý Ly',
      'tro ly Ly',
      'Chatbot',
    ]) {
      expect(phrase, phrase).toMatch(VY_ONLY);
    }

    for (const relPath of [
      ...STAGE_44_WEB_FILES,
      'apps/app/src/routes/hr-attendance.tsx',
      'apps/app/src/routes/hr-my.tsx',
      'apps/app/src/components/hr-team-directory-panel.tsx',
    ]) {
      const nonCommentText = readRepo(relPath).replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonCommentText, relPath).not.toMatch(VY_ONLY);
    }

    for (const messages of [enMessages, viMessages]) {
      for (const [path, text] of [
        ...leaves(messages.hrTeam.leaveCalendar, 'hrTeam.leaveCalendar'),
        ...leaves(messages.hrMy.leave, 'hrMy.leave'),
        ...leaves(messages.today.items.hr, 'today.items.hr'),
      ]) {
        expect(text, path).not.toMatch(VY_ONLY);
      }
    }
  });

  it('suppresses VN BHXH fields and labels on Global orgs across HrLeaveRequestDrawer and hr-my.tsx', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    state.queryHandlers.set('hr.self.leave.preview', (rawInput) => {
      const i = rawInput as { startOn: string; endOn: string; kind: HrSelfLeavePreviewResult['kind'] };
      return Promise.resolve(
        makePreview({
          startOn: i.startOn,
          endOn: i.endOn,
          kind: i.kind,
          payrollImpact: {
            localizationPack: 'global',
            currency: 'USD',
            impactKind: 'global_statutory_or_unpaid',
            estimatedDeductionAmount: null,
            dailyRateBasis: null,
            attendanceBonusAtRisk: false,
            noteCode: 'global_statutory_or_unpaid_policy',
          },
        }),
      );
    });
    state.mutationHandlers.set('hr.self.leave.submit', () =>
      Promise.resolve({ requestId: REQ_4_ID, status: 'pending_l1', days: '1' }),
    );

    try {
      // Global org (EN): neutral Sick leave / Parental leave, zero BHXH inputs even when sickness_bhxh selected
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrLeaveRequestDrawer
                open
                onOpenChange={vi.fn()}
                isGlobalOrg
                todayIso="2026-06-10"
                previewDebounceMs={0}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const kindSelect = findByTestId(rootNode, 'hr-leave-drawer-kind');
      expect(kindSelect).not.toBeNull();
      expect(kindSelect?.textContent).toContain('Sick leave');
      expect(kindSelect?.textContent).toContain('Parental leave');
      expect(kindSelect?.textContent).not.toMatch(VN_BHXH_TERMS);

      for (const bhxhKind of ['sickness_bhxh', 'maternity_bhxh'] as const) {
        await act(async () => {
          kindSelect!.value = bhxhKind;
          kindSelect!.dispatchEvent({ type: 'change', bubbles: true });
        });
        expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-fields'), bhxhKind).toBeNull();
        expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-cert'), bhxhKind).toBeNull();
      }

      const form = container.querySelector('form') as unknown as FakeDomNode | null;
      expect(form).not.toBeNull();
      await act(async () => {
        form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      const submitCall = state.calls.find((c) => c.route === 'hr.self.leave.submit');
      expect(submitCall).toBeDefined();
      expect(submitCall?.input).not.toHaveProperty('hospitalDischargeOn');
      expect(submitCall?.input).not.toHaveProperty('bhxhCertificateNo');

      // VN org: selecting sickness_bhxh renders VN BHXH certificate fields
      await act(async () => {
        setActiveLocale('vi');
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrLeaveRequestDrawer
                open
                onOpenChange={vi.fn()}
                isGlobalOrg={false}
                todayIso="2026-06-10"
                previewDebounceMs={0}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      const vnKindSelect = findByTestId(rootNode, 'hr-leave-drawer-kind');
      await act(async () => {
        vnKindSelect!.value = 'sickness_bhxh';
        vnKindSelect!.dispatchEvent({ type: 'change', bubbles: true });
      });
      expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-fields')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }

    // hr-my.tsx parity: suppresses BHXH fields, card metadata, peek fields, and passes isGlobalOrg to drawer.
    const hrMySource = readRepo('apps/app/src/routes/hr-my.tsx');
    expect(hrMySource).toContain('const showVnBhxhFields = !isGlobalOrg && isBhxhKind;');
    expect(hrMySource).toContain('!isGlobalOrg && (r.hospitalDischargeOn || r.bhxhCertificateNo)');
    expect(hrMySource).toContain('!isGlobalOrg && activeTeamRequest.hospitalDischargeOn');
    expect(hrMySource).toContain('!isGlobalOrg && activeTeamRequest.bhxhCertificateNo');
    expect(hrMySource).toContain('kindsGlobal.${');
    expect(hrMySource).toContain('<HrLeaveRequestDrawer');
    expect(hrMySource).toContain('isGlobalOrg={isGlobalOrg}');
  });

  it('enforces peer privacy in HrTeamLeaveCalendarPanel without leaking kind, reason, medical details, or manager controls', async () => {
    const sensitiveReason = 'CONFIDENTIAL_MEDICAL_BHXH_C65_DIAGNOSIS_991';
    const peerCalendarData: HrTeamLeaveCalendarReadResult = {
      viewerCapability: 'staff_peer',
      localizationPack: 'vn',
      today: '2026-06-10',
      startOn: '2026-06-08',
      endOn: '2026-06-21',
      viewMode: 'two_week',
      departments: [
        {
          id: DEPT_ENG_ID,
          name: 'Engineering',
          code: 'ENG',
          legalEntityId: ORG_LE_ID,
          activeHeadcount: 5,
          isManaged: false,
        },
      ],
      workLocations: [],
      whoIsOutToday: [
        {
          requestId: REQ_1_ID,
          source: 'leave',
          employeeId: EMP_2_ID,
          employeeName: 'Tran Minh Binh',
          departmentId: DEPT_ENG_ID,
          departmentName: 'Engineering',
          startOn: '2026-06-10',
          endOn: '2026-06-11',
          days: '2',
          isSelf: false,
        },
      ],
      next14DaysStrip: [],
      holidays: [],
      entries: [
        // Even if a hostile/malformed entry carried kind/reason, peer rendering must keep it strictly neutral.
        makeEntry({
          id: REQ_1_ID,
          employeeId: EMP_2_ID,
          employeeName: 'Tran Minh Binh',
          startOn: '2026-06-10',
          endOn: '2026-06-11',
          status: 'approved',
          isSelf: false,
          kind: 'sickness_bhxh',
          reason: sensitiveReason,
          canAct: false,
          canApprove: false,
          canReject: false,
          canCancel: false,
        }),
        makeEntry({
          id: REQ_2_ID,
          source: 'trip',
          employeeId: EMP_3_ID,
          employeeName: 'Le Thu Cuc',
          startOn: '2026-06-12',
          endOn: '2026-06-12',
          days: '1',
          status: 'approved',
          isSelf: false,
          kind: null,
          reason: 'CONFIDENTIAL_CLIENT_VISIT_NOTE',
        }),
      ],
    };

    state.queryHandlers.set('hr.team.leaveCalendar.read', () => Promise.resolve(peerCalendarData));

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrTeamLeaveCalendarPanel
                todayIso="2026-06-10"
                initialViewMode="two_week"
                canRequestLeave
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const text = rootNode.textContent;
      expect(text).toContain('Tran Minh Binh');
      expect(text).toContain('Out / OOO');
      expect(text).toContain('Le Thu Cuc');
      expect(text).toContain('Business Trip');

      // Zero sensitive peer details, manager batch controls, or Ly risk section rendered for staff_peer.
      expect(text).not.toContain(sensitiveReason);
      expect(text).not.toContain('CONFIDENTIAL_CLIENT_VISIT_NOTE');
      expect(text).not.toMatch(VN_BHXH_TERMS);
      expect(text).not.toContain('sickness_bhxh');
      expect(findByTestId(rootNode, 'hr-leave-calendar-ly-section')).toBeNull();
      expect(findByTestId(rootNode, 'hr-leave-calendar-batch-approve-btn')).toBeNull();
      expect(state.calls.some((c) => c.route === 'hr.team.leaveCalendar.aiStatus')).toBe(false);
      expect(state.calls.some((c) => c.route === 'hr.team.leaveCalendar.brief')).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('produces a sanitized RFC 5545 .ics export with zero reason, medical, BHXH, salary, or pending PII leakage', () => {
    const medicalCanary = 'C65-BHXH-INPATIENT-SURGERY-DIAGNOSIS-SECRET';
    const reasonCanary = 'PRIVATE_FAMILY_EMERGENCY_SALARY_45000000_VND';
    const pendingCanary = 'Pending Secret Employee';

    const entries: HrTeamLeaveCalendarEntry[] = [
      makeEntry({
        id: REQ_1_ID,
        source: 'leave',
        employeeName: 'Nguyen Van An',
        startOn: '2026-06-10',
        endOn: '2026-06-12',
        status: 'approved',
        kind: 'sickness_bhxh',
        reason: `${medicalCanary} ${reasonCanary}`,
      }),
      makeEntry({
        id: REQ_2_ID,
        source: 'trip',
        employeeName: 'Tran Minh Binh',
        startOn: '2026-06-15',
        endOn: '2026-06-15',
        days: '1',
        status: 'approved',
        kind: null,
        reason: 'CONFIDENTIAL_CONTRACT_NEGOTIATION',
      }),
      makeEntry({
        id: REQ_3_ID,
        source: 'leave',
        employeeName: pendingCanary,
        startOn: '2026-06-18',
        endOn: '2026-06-19',
        status: 'pending_l1',
        kind: 'maternity_bhxh',
        reason: 'MATERNITY_PENDING_PRIVATE',
      }),
      makeEntry({
        id: REQ_4_ID,
        source: 'leave',
        employeeName: 'Pending Final Secret',
        startOn: '2026-06-20',
        endOn: '2026-06-20',
        status: 'pending_final',
        kind: 'unpaid_leave',
        reason: 'UNPAID_PENDING_PRIVATE',
      }),
    ];

    for (const lang of ['en', 'vi'] as const) {
      const ics = buildLeaveCalendarIcs({
        entries,
        lang,
        dtStamp: '20260601T000000Z',
      });

      expect(ics.startsWith('BEGIN:VCALENDAR\r\n'), lang).toBe(true);
      expect(ics.endsWith('END:VCALENDAR\r\n'), lang).toBe(true);
      // Every physical line respects RFC 5545 Section 3.1 <= 75 UTF-8 octets.
      for (const line of ics.split('\r\n')) {
        expect(UTF8_ENCODER.encode(line).length, `${lang} line octet limit`).toBeLessThanOrEqual(75);
      }

      // Only the 2 approved entries are emitted; pending requests are excluded completely.
      expect(ics.match(/BEGIN:VEVENT/g), `${lang} event count`).toHaveLength(2);
      expect(ics, lang).toContain(`DTSTART;VALUE=DATE:20260610`);
      expect(ics, lang).toContain(`DTEND;VALUE=DATE:${nextLocalDateIso('2026-06-12').replaceAll('-', '')}`);
      expect(ics, lang).toContain(
        lang === 'en' ? 'SUMMARY:Nguyen Van An - Out of office' : 'SUMMARY:Nguyen Van An - Vắng mặt (OOO)',
      );
      expect(ics, lang).toContain(
        lang === 'en' ? 'SUMMARY:Tran Minh Binh - Business Trip' : 'SUMMARY:Tran Minh Binh - Công tác',
      );

      // Strictly zero reason, medical, BHXH, salary, pending employee name, or DESCRIPTION field.
      expect(ics, `${lang} no DESCRIPTION`).not.toMatch(/^DESCRIPTION:/m);
      expect(ics, `${lang} no medical`).not.toContain(medicalCanary);
      expect(ics, `${lang} no reason`).not.toContain(reasonCanary);
      expect(ics, `${lang} no trip reason`).not.toContain('CONFIDENTIAL_CONTRACT_NEGOTIATION');
      expect(ics, `${lang} no pending_l1`).not.toContain(pendingCanary);
      expect(ics, `${lang} no pending_final`).not.toContain('Pending Final Secret');
      expect(ics, `${lang} no kind/BHXH`).not.toMatch(/sickness_bhxh|maternity_bhxh|unpaid_leave|BHXH/i);
    }
  });
});
