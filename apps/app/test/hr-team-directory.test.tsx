// SPDX-License-Identifier: AGPL-3.0-only
// UI & i18n unit tests for HR Stage 7B (#5379):
// Team Absence Calendar, Visual Org Chart, RBAC Directory, Celebrations, Overlap Warning & Ly Coverage Card.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrTeamAbsencesResult,
  HrTeamCelebrationsResult,
  HrTeamDirectoryResult,
  HrTeamOrgChartResult,
} from '@ludy/kernel-contract';
import {
  HR_TEAM_TABS,
  HrAbsenceCoverageCard,
  HrTeamDirectoryWorkspace,
  HrTeammateOverlapAlert,
  nextHrTeamTab,
} from '../src/components/hr-team-directory-panel.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 7B Team Directory, Org Chart & Absence Calendar UI (#5379)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('has complete vi/en translations for hrTeam, commands.hr.team, and hr_absence_coverage_summary', () => {
    for (const msg of [viMessages, enMessages]) {
      expect(msg.aiMeter.features.hr_absence_coverage_summary).toBeTruthy();
      expect(msg.today.items.hr.teamBirthdays).toBeTruthy();
      expect(msg.today.items.hr.teamAnniversaries).toBeTruthy();
      expect(msg.commands.hr.team.directory).toBeTruthy();
      expect(msg.commands.hr.team.org_chart).toBeTruthy();
      expect(msg.commands.hr.team.absences).toBeTruthy();
      expect(msg.commands.hr.team.celebrations).toBeTruthy();
      expect(msg.commands.hr.team.absence_coverage.read).toBeTruthy();
      expect(msg.commands.hr.team.absence_coverage.audit).toBeTruthy();
      expect(msg.hrEmployees.overlapWarning).toBeTruthy();
      expect(msg.hrEmployees.overlapSummary).toBeTruthy();
      expect(msg.hrTeam.tabs.absences).toBeTruthy();
      expect(msg.hrTeam.tabs.orgChart).toBeTruthy();
      expect(msg.hrTeam.tabs.directory).toBeTruthy();
      expect(msg.hrTeam.tabs.celebrations).toBeTruthy();
    }
  });

  it('renders accessible 44px tabs, absence calendar, org chart, directory, and celebrations without exposing PII', () => {
    const orgChartData: HrTeamOrgChartResult = {
      departments: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          name: 'Kỹ thuật',
          code: 'ENG',
          payFunction: 'production',
          managerUserId: '00000000-0000-7000-8000-000000000020',
          managerName: 'Trưởng Phòng Kỹ Thuật',
          activeEmployees: 2,
          members: [
            {
              id: '00000000-0000-7000-8000-000000000101',
              legalEntityId: '00000000-0000-7000-8000-000000000001',
              displayName: 'Nguyễn Văn An',
              jobTitle: 'Backend Engineer',
              departmentId: '00000000-0000-7000-8000-000000000010',
              departmentName: 'Kỹ thuật',
              workEmail: 'an@hr7b.test',
              startedOn: '2024-11-29',
              tenureBucket: '1_to_3y',
              isManager: false,
            },
          ],
        },
      ],
      unassignedMembers: [],
      unassignedCount: 0,
      totalActive: 2,
    };
    const absencesData: HrTeamAbsencesResult = {
      startOn: '2026-11-29',
      endOn: '2026-12-13',
      items: [
        {
          requestId: '00000000-0000-7000-8000-000000000201',
          source: 'leave',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          employeeId: '00000000-0000-7000-8000-000000000101',
          employeeName: 'Nguyễn Văn An',
          departmentId: '00000000-0000-7000-8000-000000000010',
          departmentName: 'Kỹ thuật',
          startOn: '2026-12-08',
          endOn: '2026-12-09',
          days: '2',
        },
      ],
    };
    const dirData: HrTeamDirectoryResult = {
      items: orgChartData.departments[0]!.members,
      totalActive: 2,
    };
    const celebrationsData: HrTeamCelebrationsResult = {
      today: '2026-11-29',
      items: [
        {
          employeeId: '00000000-0000-7000-8000-000000000101',
          displayName: 'Nguyễn Văn An',
          departmentId: '00000000-0000-7000-8000-000000000010',
          departmentName: 'Kỹ thuật',
          kind: 'birthday',
          dayMonth: '30/11',
          occurrenceDate: '2026-11-30',
          yearsOfService: null,
        },
      ],
    };

    cache.current.setQueryData(['hr', 'team', 'orgChart', {}], orgChartData);
    cache.current.setQueryData(
      ['hr', 'team', 'absences', { startOn: absencesData.startOn, endOn: absencesData.endOn }],
      absencesData,
    );
    cache.current.setQueryData(['hr', 'team', 'directory', {}], dirData);
    cache.current.setQueryData(['hr', 'team', 'celebrations', { windowDays: 30 }], celebrationsData);

    const absHtml = wrap(<HrTeamDirectoryWorkspace mode="manager" initialTab="absences" />, 'vi');
    expect(absHtml).toContain('role="tablist"');
    expect(absHtml).toContain('min-h-11');
    expect(absHtml).toContain('hr-absence-coverage-card');
    expect(absHtml).toContain(viMessages.hrTeam.tabs.absences);

    const chartHtml = wrap(<HrTeamDirectoryWorkspace mode="self" canViewCoverage={false} initialTab="orgChart" />, 'en');
    expect(chartHtml).toContain('Kỹ thuật');
    expect(chartHtml).toContain('Trưởng Phòng Kỹ Thuật');
    expect(chartHtml).not.toContain('hr-absence-coverage-card');

    const dirHtml = wrap(<HrTeamDirectoryWorkspace mode="self" initialTab="directory" />, 'vi');
    expect(dirHtml).toContain('Nguyễn Văn An');
    expect(dirHtml).toContain('an@hr7b.test');

    const celHtml = wrap(<HrTeamDirectoryWorkspace mode="self" initialTab="celebrations" />, 'vi');
    expect(celHtml).toContain('30/11');

    const overlapHtml = wrap(
      <HrTeammateOverlapAlert
        overlaps={[
          {
            requestId: '00000000-0000-7000-8000-000000000201',
            source: 'leave',
            employeeId: '00000000-0000-7000-8000-000000000101',
            employeeName: 'Nguyễn Văn An',
            startOn: '2026-12-08',
            endOn: '2026-12-09',
          },
        ]}
      />,
      'vi',
    );
    expect(overlapHtml).toContain('Nguyễn Văn An');
    expect(overlapHtml).toContain('Trùng lịch phòng ban (1)');

    const covHtml = wrap(<HrAbsenceCoverageCard lang="en" />, 'en');
    expect(covHtml).toContain(enMessages.hrTeam.absences.coverageBadge);
  });

  it('supports ArrowLeft/ArrowRight/Home/End roving tab focus and binds aria-controls/aria-labelledby without dangling IDs (#5451)', () => {
    expect(HR_TEAM_TABS).toEqual(['absences', 'orgChart', 'directory', 'celebrations']);

    // ArrowRight wraps forward around the tablist
    expect(nextHrTeamTab('absences', 'ArrowRight')).toBe('orgChart');
    expect(nextHrTeamTab('orgChart', 'ArrowRight')).toBe('directory');
    expect(nextHrTeamTab('directory', 'ArrowRight')).toBe('celebrations');
    expect(nextHrTeamTab('celebrations', 'ArrowRight')).toBe('absences');

    // ArrowLeft wraps backward around the tablist
    expect(nextHrTeamTab('absences', 'ArrowLeft')).toBe('celebrations');
    expect(nextHrTeamTab('celebrations', 'ArrowLeft')).toBe('directory');
    expect(nextHrTeamTab('directory', 'ArrowLeft')).toBe('orgChart');
    expect(nextHrTeamTab('orgChart', 'ArrowLeft')).toBe('absences');

    // Home/End jump to first/last tab; unrelated keys are ignored
    expect(nextHrTeamTab('directory', 'Home')).toBe('absences');
    expect(nextHrTeamTab('orgChart', 'End')).toBe('celebrations');
    expect(nextHrTeamTab('absences', 'Tab')).toBeNull();
    expect(nextHrTeamTab('absences', 'Enter')).toBeNull();
    expect(nextHrTeamTab('absences', 'ArrowUp')).toBeNull();

    // Verify SSR ARIA bindings for each active tab without dangling aria-controls on inactive tabs
    for (const mode of ['manager', 'self'] as const) {
      for (const activeTab of HR_TEAM_TABS) {
        const html = wrap(<HrTeamDirectoryWorkspace mode={mode} initialTab={activeTab} />, 'vi');
        const activeTabId = `hr-team-tab-${mode}-${activeTab}`;
        const activePanelId = `hr-team-tabpanel-${mode}-${activeTab}`;

        const activeBtnMatch = new RegExp(`<button[^>]*id="${activeTabId}"[^>]*>`).exec(html);
        expect(activeBtnMatch?.[0]).toBeTruthy();
        expect(activeBtnMatch?.[0]).toContain('role="tab"');
        expect(activeBtnMatch?.[0]).toContain('aria-selected="true"');
        expect(activeBtnMatch?.[0]).toContain(`aria-controls="${activePanelId}"`);
        expect(activeBtnMatch?.[0]).toContain('tabindex="0"');

        const panelMatch = new RegExp(`<div[^>]*id="${activePanelId}"[^>]*>`).exec(html);
        expect(panelMatch?.[0]).toBeTruthy();
        expect(panelMatch?.[0]).toContain('role="tabpanel"');
        expect(panelMatch?.[0]).toContain(`aria-labelledby="${activeTabId}"`);
        if (activeTab === 'orgChart') {
          expect(panelMatch?.[0]).toContain('tabindex="0"');
        }

        for (const otherTab of HR_TEAM_TABS) {
          if (otherTab === activeTab) continue;
          const otherTabId = `hr-team-tab-${mode}-${otherTab}`;
          const otherBtnMatch = new RegExp(`<button[^>]*id="${otherTabId}"[^>]*>`).exec(html);
          expect(otherBtnMatch?.[0]).toBeTruthy();
          expect(otherBtnMatch?.[0]).toContain('aria-selected="false"');
          expect(otherBtnMatch?.[0]).toContain('tabindex="-1"');
          expect(otherBtnMatch?.[0]).not.toContain('aria-controls');
        }
      }
    }
  });
});
