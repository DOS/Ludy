// SPDX-License-Identifier: AGPL-3.0-only
// Stage 34 S34-2 (#9515): Global Cmd+K HR Quick Actions, Vietnamese/English HR NAV_KEYWORDS,
// hrEmployeesRoute.validateSearch + hrMyRoute.validateSearch, RBAC role gating (owner/admin vs member vs viewer),
// and salary-safe Employee Quick Search entry builder and CommandPalettePanel rendering.
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HrTeamDirectoryMember } from '@ludy/kernel-contract';
import { CommandPalettePanel } from '../src/components/command-palette.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { ALL_NAV, NAV_KEYWORDS, isShellItemHidden, paletteName, type NavMessage, type ShellVisibility } from '../src/lib/apps.ts';
import { MAX_PALETTE_EMPLOYEES, PALETTE_GROUPS, filterPalette, withFound, type PaletteEntry } from '../src/lib/palette.ts';
import {
  buildEmployeePaletteEntries,
  buildQuickActionEntries,
  formatEmployeeRecentDetail,
  type HrQuickActionRole,
} from '../src/lib/palette-entries.ts';
import { detailSectionKeyForPath, isRecentItemVisible } from '../src/lib/palette-recents.ts';

const session = vi.hoisted(() => ({ modules: ['kernel', 'hr'] as string[], token: 'token' as string | null }));
vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => session.token,
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: session.modules }),
}));

type Router = (typeof import('../src/router.tsx'))['router'];
type ParseHrEmployeesSearch = (typeof import('../src/router.tsx'))['parseHrEmployeesSearch'];
type ParseHrMySearch = (typeof import('../src/router.tsx'))['parseHrMySearch'];

let router: Router;
let parseHrEmployeesSearch: ParseHrEmployeesSearch;
let parseHrMySearch: ParseHrMySearch;

beforeAll(async () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' },
    addEventListener() {},
    removeEventListener() {},
    localStorage: storage,
    sessionStorage: storage,
  });
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  ({ router, parseHrEmployeesSearch, parseHrMySearch } = await import('../src/router.tsx'));
}, 30_000);

afterAll(() => {
  vi.unstubAllGlobals();
});

const MANAGER_VIS: ShellVisibility = { manager: true, hrMember: true, showAiConnections: false };
const MEMBER_VIS: ShellVisibility = { manager: false, hrMember: true, showAiConnections: false };
const VIEWER_VIS: ShellVisibility = { manager: false, hrMember: false, showAiConnections: false };

function navEntries(visibility: ShellVisibility, locale: 'vi' | 'en' = 'vi'): PaletteEntry[] {
  const tn = (locale === 'vi' ? viMessages : enMessages).nav as unknown as Record<string, string>;
  return ALL_NAV.filter((item) => !isShellItemHidden(item, visibility)).map((item) => ({
    id: `go:${item.to}`,
    group: 'go' as const,
    label: paletteName(item.label, (key: NavMessage) => tn[key] ?? key),
    ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}),
    run: () => undefined,
  }));
}

function quickActionsForRole(hrRole: HrQuickActionRole, locale: 'vi' | 'en' = 'vi') {
  const messages = locale === 'vi' ? viMessages : enMessages;
  const navigated: string[] = [];
  const entries = buildQuickActionEntries({
    slug: 'hoa-sen',
    orgs: [{ orgId: 'org-1', slug: 'hoa-sen', name: 'Công ty Hoa Sen' }],
    currentOrgName: 'Công ty Hoa Sen',
    locale,
    theme: 'light',
    canQuickCapture: false,
    canCreateTeamTask: false,
    hrRole,
    strings: {
      newTask: messages.palette.newTask,
      quickCapturePalette: messages.myWork.quickCapturePalette,
      tasksLabel: messages.nav.tasks,
      hr: messages.palette.hr,
      switchThemeAction: messages.palette.switchThemeAction,
      switchOrgAction: messages.palette.switchOrgAction,
      currentChoice: messages.palette.currentChoice,
      switchOrg: (name) => messages.palette.switchOrg.replace('{name}', name),
      switchLocale: (name) => messages.palette.switchLocale.replace('{name}', name),
      allClients: messages.nav.allClients,
      addOrg: messages.nav.addOrg,
      themeName: (th) => messages.common.themes[th],
      signOut: messages.common.signOut,
    },
    onQuickCapture: () => undefined,
    onNewTeamTask: () => undefined,
    hrHandlers: {
      onNewEmployee: () => navigated.push('/hoa-sen/hr/employees?action=new'),
      onPayroll: () => navigated.push('/hoa-sen/hr/payroll'),
      onAttendance: () => navigated.push('/hoa-sen/hr/attendance'),
      onDeclarations: () => navigated.push('/hoa-sen/hr/declarations'),
      onBankTemplates: () => navigated.push('/hoa-sen/hr/bank-templates'),
      onRecruiting: () => navigated.push('/hoa-sen/hr/recruiting'),
      onMyHr: () => navigated.push('/hoa-sen/hr/my'),
      onMyAttendance: () => navigated.push('/hoa-sen/hr/my?tab=attendance'),
      onMyPay: () => navigated.push('/hoa-sen/hr/my?tab=pay'),
    },
    onSwitchOrg: () => undefined,
    onOpenClients: () => undefined,
    onAddOrg: () => undefined,
    onSetLocale: () => undefined,
    onSetTheme: () => undefined,
    onSignOut: () => undefined,
  });
  return { entries, navigated };
}

describe('HR Stage 34 S34-2 global Cmd+K quick actions & salary-safe search (#9515)', () => {
  it('registers the employees palette group and bilingual palette.hr i18n keys without dashes or assistant framing', () => {
    expect(PALETTE_GROUPS).toContain('employees');
    expect(PALETTE_GROUPS.indexOf('employees')).toBeLessThan(PALETTE_GROUPS.indexOf('orgs'));
    expect(PALETTE_GROUPS.indexOf('employees')).toBeLessThan(PALETTE_GROUPS.indexOf('actions'));

    expect(viMessages.palette.groups.employees).toBe('Nhân viên');
    expect(enMessages.palette.groups.employees).toBe('Employees');

    const viKeys = Object.keys(viMessages.palette.hr).sort();
    const enKeys = Object.keys(enMessages.palette.hr).sort();
    expect(viKeys).toEqual(enKeys);

    const forbidden = /[\u2013\u2014]|Hỏi Ly|assistant|trợ lý|chatbot/i;
    for (const msg of Object.values(viMessages.palette.hr)) {
      expect(msg.trim()).not.toBe('');
      expect(msg).not.toMatch(forbidden);
    }
    for (const msg of Object.values(enMessages.palette.hr)) {
      expect(msg.trim()).not.toBe('');
      expect(msg).not.toMatch(forbidden);
    }
  });

  it('finds all 7 HR routes via unaccented Vietnamese and English NAV_KEYWORDS with strict RBAC visibility', () => {
    const managerNav = navEntries(MANAGER_VIS, 'vi');
    expect(filterPalette(managerNav, 'nhan vien').map((e) => e.id)).toContain('go:/$slug/hr/employees');
    expect(filterPalette(managerNav, 'cham cong').map((e) => e.id)).toContain('go:/$slug/hr/attendance');
    expect(filterPalette(managerNav, 'tuyen dung').map((e) => e.id)).toContain('go:/$slug/hr/recruiting');
    expect(filterPalette(managerNav, 'bang luong').map((e) => e.id)).toContain('go:/$slug/hr/payroll');
    expect(filterPalette(managerNav, 'ke khai').map((e) => e.id)).toContain('go:/$slug/hr/declarations');
    expect(filterPalette(managerNav, 'mau file luong').map((e) => e.id)).toContain('go:/$slug/hr/bank-templates');
    expect(filterPalette(managerNav, 'cong nhan vien').map((e) => e.id)).toContain('go:/$slug/hr/my');

    const managerNavEn = navEntries(MANAGER_VIS, 'en');
    expect(filterPalette(managerNavEn, 'payroll').map((e) => e.id)).toContain('go:/$slug/hr/payroll');
    expect(filterPalette(managerNavEn, 'attendance').map((e) => e.id)).toContain('go:/$slug/hr/attendance');
    expect(filterPalette(managerNavEn, 'declarations').map((e) => e.id)).toContain('go:/$slug/hr/declarations');
    expect(filterPalette(managerNavEn, 'bank templates').map((e) => e.id)).toContain('go:/$slug/hr/bank-templates');
    expect(filterPalette(managerNavEn, 'recruiting').map((e) => e.id)).toContain('go:/$slug/hr/recruiting');

    // Member only sees /hr/my in navigation; viewer sees zero HR routes.
    const memberHrIds = navEntries(MEMBER_VIS).filter((e) => e.id.includes('/hr/')).map((e) => e.id);
    expect(memberHrIds).toEqual(['go:/$slug/hr/my']);

    const viewerHrIds = navEntries(VIEWER_VIS).filter((e) => e.id.includes('/hr/')).map((e) => e.id);
    expect(viewerHrIds).toEqual([]);
  });

  it('validates hrEmployeesRoute and hrMyRoute search params and strips unknown params', async () => {
    const validId = '00000000-0000-7000-8000-000000000101';
    expect(
      parseHrEmployeesSearch({
        action: 'new',
        employeeId: validId.toUpperCase(),
        tab: 'offboarding',
        focus: 'probation',
        extra: 'ignore',
      }),
    ).toEqual({
      action: 'new',
      employeeId: validId,
      tab: 'offboarding',
      focus: 'probation',
    });

    expect(
      parseHrEmployeesSearch({
        action: 'delete',
        employeeId: 'not-a-uuid',
        tab: 'salary',
        focus: 'wage',
      }),
    ).toEqual({});

    expect(
      parseHrMySearch({
        tab: 'attendance',
        runId: validId.toUpperCase(),
        timesheetPeriodId: validId,
        qr: 'qr-secret-1',
        extra: 'drop',
      }),
    ).toEqual({
      tab: 'attendance',
      runId: validId,
      timesheetPeriodId: validId,
      qr: 'qr-secret-1',
    });
    expect(parseHrMySearch({ tab: 'admin', runId: 'bad', qr: 'x'.repeat(513) })).toEqual({});
    expect(parseHrMySearch({ qr: 'x'.repeat(512) })).toEqual({ qr: 'x'.repeat(512) });

    session.modules = ['kernel', 'hr'];
    const loadStrictSearch = async (routeId: '/$slug/hr/employees' | '/$slug/hr/my', entry: string) => {
      const r = createRouter({
        routeTree: router.routeTree,
        history: createMemoryHistory({ initialEntries: [entry] }),
        isServer: false,
      });
      await r.load();
      const match = r.state.matches.find((m) => m.routeId === routeId) as
        | { _strictSearch?: Record<string, unknown> }
        | undefined;
      return {
        pathname: r.state.location.pathname,
        strictSearch: match?._strictSearch,
      };
    };

    expect(await loadStrictSearch('/$slug/hr/employees', '/acme/hr/employees?action=new&bogus=1')).toEqual({
      pathname: '/acme/hr/employees',
      strictSearch: { action: 'new' },
    });

    expect(
      await loadStrictSearch(
        '/$slug/hr/employees',
        `/acme/hr/employees?employeeId=${validId}&tab=contracts&focus=expiring&bad=drop`,
      ),
    ).toEqual({
      pathname: '/acme/hr/employees',
      strictSearch: { employeeId: validId, tab: 'contracts', focus: 'expiring' },
    });

    expect(await loadStrictSearch('/$slug/hr/my', '/acme/hr/my?tab=pay&bogus=1')).toEqual({
      pathname: '/acme/hr/my',
      strictSearch: { tab: 'pay' },
    });

    const navRouter = createRouter({
      routeTree: router.routeTree,
      history: createMemoryHistory({ initialEntries: ['/acme/overview'] }),
      isServer: false,
    });
    await navRouter.load();
    const builtNew = navRouter.buildLocation({
      to: '/$slug/hr/employees',
      params: { slug: 'acme' },
      search: { action: 'new' },
    });
    expect(builtNew.pathname).toBe('/acme/hr/employees');
    expect(builtNew.searchStr).toBe('?action=new');
    const builtEmp = navRouter.buildLocation({
      to: '/$slug/hr/employees',
      params: { slug: 'acme' },
      search: { employeeId: validId },
    });
    expect(builtEmp.pathname).toBe('/acme/hr/employees');
    expect(builtEmp.searchStr).toBe(`?employeeId=${validId}`);

    const builtMy = navRouter.buildLocation({
      to: '/$slug/hr/my',
      params: { slug: 'acme' },
      search: { tab: 'attendance' },
    });
    expect(builtMy.pathname).toBe('/acme/hr/my');
    expect(builtMy.searchStr).toBe('?tab=attendance');

    const hrMyRouteObj = router.routesById['/$slug/hr/my'];
    const remountDeps = hrMyRouteObj?.options.remountDeps as
      | ((ctx: { params: { slug: string }; search: Record<string, unknown> }) => unknown)
      | undefined;
    expect(remountDeps?.({ params: { slug: 'acme' }, search: { tab: 'attendance' } })).not.toEqual(
      remountDeps?.({ params: { slug: 'acme' }, search: { tab: 'pay' } }),
    );
  });

  it('gates HR quick actions strictly between manager, member, and viewer', () => {
    const manager = quickActionsForRole('manager', 'vi');
    const managerHr = manager.entries.filter((e) => e.id.startsWith('action:hr-'));
    expect(managerHr.map((e) => e.id)).toEqual([
      'action:hr-new-employee',
      'action:hr-payroll',
      'action:hr-attendance',
      'action:hr-declarations',
      'action:hr-bank-templates',
      'action:hr-recruiting',
      'action:hr-my',
    ]);
    const newEmpMatch = filterPalette(manager.entries, 'them nhan vien moi').find(
      (e) => e.id === 'action:hr-new-employee',
    );
    expect(newEmpMatch?.label).toBe('Thêm nhân viên mới');
    newEmpMatch?.run();
    expect(manager.navigated).toEqual(['/hoa-sen/hr/employees?action=new']);

    const member = quickActionsForRole('member', 'vi');
    const memberHr = member.entries.filter((e) => e.id.startsWith('action:hr-'));
    expect(memberHr.map((e) => e.id)).toEqual(['action:hr-my-attendance', 'action:hr-my-pay']);
    expect(filterPalette(member.entries, 'them nhan vien').filter((e) => e.id.startsWith('action:hr-'))).toEqual([]);
    expect(filterPalette(member.entries, 'bang luong').filter((e) => e.id.startsWith('action:hr-'))).toEqual([]);
    memberHr.forEach((e) => e.run());
    expect(member.navigated).toEqual(['/hoa-sen/hr/my?tab=attendance', '/hoa-sen/hr/my?tab=pay']);

    const viewer = quickActionsForRole('none', 'vi');
    expect(viewer.entries.filter((e) => e.id.startsWith('action:hr-'))).toEqual([]);
  });

  it('renders at most 8 salary-safe employee directory entries with zero salary or sealed PII exposure', () => {
    const selected: string[] = [];
    const pollutedDirectoryPayload = Array.from({ length: 12 }, (_, idx) => ({
      id: `00000000-0000-7000-8000-0000000002${String(idx).padStart(2, '0')}`,
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      displayName: idx === 0 ? 'Nguyễn Văn An' : `Nhân viên ${idx}`,
      jobTitle: idx === 0 ? 'Trưởng nhóm Kỹ thuật' : 'Chuyên viên',
      departmentId: '00000000-0000-7000-8000-000000000010',
      departmentName: 'Kỹ thuật',
      workEmail: idx === 0 ? 'an@example.test' : `nv${idx}@example.test`,
      startedOn: '2024-01-01',
      tenureBucket: '1_to_3y' as const,
      isManager: idx === 0,
      baseWage: '45000000',
      hourlyRate: '250000',
      pieceRate: '99000',
      idNumber: '001094000002',
      bankAccount: '000022220002',
      taxCode: '8123456789',
      bhxhNumber: '7900000001',
      address: '123 Secret Address',
      phone: '0909123456',
    })) as unknown as HrTeamDirectoryMember[];

    const employeeEntries = buildEmployeePaletteEntries(pollutedDirectoryPayload, (emp) => {
      selected.push(`/hoa-sen/hr/employees?employeeId=${emp.id}`);
    });

    expect(employeeEntries).toHaveLength(MAX_PALETTE_EMPLOYEES);
    expect(employeeEntries[0]?.group).toBe('employees');
    expect(employeeEntries[0]?.label).toBe('Nguyễn Văn An');
    expect(employeeEntries[0]?.detail).toBe('Trưởng nhóm Kỹ thuật · Kỹ thuật · an@example.test');
    expect(formatEmployeeRecentDetail(pollutedDirectoryPayload[0]!)).toBe('Trưởng nhóm Kỹ thuật · Kỹ thuật');
    employeeEntries[0]?.run();
    expect(selected).toEqual(['/hoa-sen/hr/employees?employeeId=00000000-0000-7000-8000-000000000200']);

    const merged = withFound([], employeeEntries);
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <CommandPalettePanel
          entries={[]}
          found={merged}
          query="nguyen an"
          onQueryChange={() => undefined}
          active={0}
          onActiveChange={() => undefined}
          activeSubmenu={null}
          onExitSubmenu={() => undefined}
          onRun={() => undefined}
        />
      </IntlProvider>,
    );

    expect(html).toContain(`role="group" aria-label="${viMessages.palette.groups.employees}"`);
    expect(html).toContain('Nguyễn Văn An');
    expect(html).toContain('Trưởng nhóm Kỹ thuật · Kỹ thuật · an@example.test');

    for (const secret of [
      '45000000',
      '250000',
      '99000',
      '001094000002',
      '000022220002',
      '8123456789',
      '7900000001',
      '123 Secret Address',
      '0909123456',
    ]) {
      expect(html).not.toContain(secret);
    }

    // Recent employee links remain strictly manager-only after role downgrade or HR module disable.
    const recentEmpPath = '/hr/employees?employeeId=00000000-0000-7000-8000-000000000200';
    expect(detailSectionKeyForPath(recentEmpPath)).toBeNull();
    expect(isRecentItemVisible({ path: recentEmpPath }, { modules: ['kernel', 'hr'], visibility: MANAGER_VIS })).toBe(
      true,
    );
    expect(isRecentItemVisible({ path: recentEmpPath }, { modules: ['kernel', 'hr'], visibility: MEMBER_VIS })).toBe(
      false,
    );
    expect(isRecentItemVisible({ path: recentEmpPath }, { modules: ['kernel', 'hr'], visibility: VIEWER_VIS })).toBe(
      false,
    );
    expect(isRecentItemVisible({ path: recentEmpPath }, { modules: ['kernel'], visibility: MANAGER_VIS })).toBe(false);
  });
});
