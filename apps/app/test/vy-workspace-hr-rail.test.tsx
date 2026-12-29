// SPDX-License-Identifier: AGPL-3.0-only
// Ly's deterministic HR watches in Vy's workspace rail (#9729): status mapping, in-app href validation, attribution and rendering.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HrActionFeedItem } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { VyTasksRail } from '../src/components/vy/vy-tasks-rail.tsx';
import {
  HR_CERTIFICATE_WATCH_HREFS,
  HR_WATCH_ID_PREFIX,
  hrTodayWatchHref,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  safeHrHref,
  type HrWatchLabels,
} from '../src/lib/vy-hr-watches.ts';

function item(over: Partial<HrActionFeedItem> & Pick<HrActionFeedItem, 'id' | 'category'>): HrActionFeedItem {
  return {
    bucket: 'days_16_30',
    count: 2,
    dueDate: '2026-12-30',
    daysRemaining: 12,
    href: '/hr/employees',
    severity: 'info',
    ...over,
  };
}

const LABELS: HrWatchLabels = {
  ownerName: 'Ly',
  title: (id) => `title:${id}`,
  count: (count) => `${count} items`,
  due: (date) => `Due ${date}`,
  noDue: 'No due date',
  sourceType: 'HR',
  openStep: 'Open the HR screen',
};

function wrap(ui: ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(<I18nProvider>{ui}</I18nProvider>);
}

describe('Ly HR watches in the Vy workspace rail (#9729)', () => {
  it('maps drafts and open cycles to review, approvals and near deadlines to input, the rest to tracking', () => {
    expect(hrWatchStatus({ category: 'draft_payroll_runs', bucket: 'attention' })).toBe('readyForReview');
    expect(hrWatchStatus({ category: 'open_appraisal_cycles', bucket: 'attention' })).toBe('readyForReview');
    expect(hrWatchStatus({ category: 'pli_01_window', bucket: 'within_7d' })).toBe('readyForReview');
    expect(hrWatchStatus({ category: 'pending_approvals', bucket: 'attention' })).toBe('needsInput');
    for (const category of ['contract_renewal', 'probation', 'work_permits', 'certificates'] as const) {
      expect(hrWatchStatus({ category, bucket: 'overdue' })).toBe('needsInput');
      expect(hrWatchStatus({ category, bucket: 'within_7d' })).toBe('needsInput');
      expect(hrWatchStatus({ category, bucket: 'days_8_15' })).toBe('tracking');
    }
    for (const category of [
      'leave_carryover',
      'missing_onboarding_docs',
      'unreturned_offboarding_assets',
      'pending_pit_forms',
    ] as const) {
      expect(hrWatchStatus({ category, bucket: 'overdue' })).toBe('tracking');
    }
  });

  it('accepts only in-app HR paths', () => {
    expect(safeHrHref('/hr/employees')).toBe('/hr/employees');
    expect(safeHrHref('/hr')).toBe('/hr');
    expect(safeHrHref('/hr/attendance?tab=corrections')).toBe('/hr/attendance?tab=corrections');
    for (const bad of [
      'https://evil.example/hr',
      '//evil.example/hr',
      '/hrx',
      '/other-org/hr/employees',
      '/o/other-org/hr',
      '/hr/../settings',
      '/hr/%2e%2e/settings',
      '/hr//evil.example',
      '/hr\\evil',
      '/hr/em ployees',
      'javascript:alert(1)',
    ]) {
      expect(safeHrHref(bad), bad).toBeNull();
    }
  });

  it('builds rail tasks attributed to Ly with counts, due dates and the HR path, dropping unsafe links', () => {
    const tasks = hrWatchesToTasks(
      [
        item({ id: 'pending-approvals', category: 'pending_approvals', bucket: 'attention', count: 3, dueDate: null }),
        item({ id: 'draft-payroll-runs', category: 'draft_payroll_runs', href: '/hr/payroll' }),
        item({ id: 'certificates-upcoming', category: 'certificates', href: '//evil.example/hr' }),
      ],
      LABELS,
    );
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toEqual({
      id: `${HR_WATCH_ID_PREFIX}pending-approvals`,
      title: 'title:pending-approvals',
      status: 'needsInput',
      timestamp: 'No due date',
      sourceRecords: [{ id: 'pending-approvals', name: '3 items', type: 'HR' }],
      planSteps: ['Open the HR screen'],
      href: '/hr/employees',
      owner: 'Ly',
    });
    expect(tasks[1]).toMatchObject({ status: 'readyForReview', timestamp: 'Due 2026-12-30', href: '/hr/payroll' });
    expect(hrWatchesToTasks([], LABELS)).toEqual([]);
  });

  it('renders the watches with clean 2-line rows, no preparedBy attribution clutter, and 44 px rows in both languages (#13663)', () => {
    const tasks = hrWatchesToTasks([item({ id: 'probation-overdue', category: 'probation', bucket: 'overdue' })], LABELS);
    const html = { vi: '', en: '' };
    for (const locale of ['vi', 'en'] as const) {
      html[locale] = wrap(
        <VyTasksRail filter="all" onFilterChange={() => undefined} tasks={tasks} onSelectTask={() => undefined} />,
        locale,
      );
      expect(html[locale]).toContain('data-testid="vy-rail-hr-watch"');
      expect(html[locale]).not.toContain('data-testid="vy-rail-task-owner"');
      expect(html[locale]).not.toContain('data-testid="vy-rail-status-badge"');
      expect(html[locale]).toContain('min-h-11');
    }
    expect(html.vi).not.toContain('Ly chuẩn bị');
    expect(html.en).not.toContain('Prepared by Ly');
  });

  it('routes certificate watches to /hr/employees?tab=records&section=certificates', () => {
    expect(hrWatchHref({ href: '/hr/employees', tabHint: 'certificates', category: 'certificates' })).toBe(
      '/hr/employees?tab=records&section=certificates',
    );
    expect(hrWatchHref({ href: '//evil.example/hr', tabHint: 'certificates', category: 'certificates' })).toBeNull();
    expect(Object.keys(HR_CERTIFICATE_WATCH_HREFS).sort()).toEqual([
      'certificates-expired',
      'certificates-expiring',
    ]);
    expect(hrTodayWatchHref('certificates-expiring')).toBe('/hr/employees?tab=records&section=certificates');
    expect(hrTodayWatchHref('certificates-expired')).toBe('/hr/employees?tab=records&section=certificates');
  });

  it('ships matching VI/EN rail strings with no em or en dashes', () => {
    const keys = (o: object) => Object.keys(o).sort();
    expect(keys(viMessages.vyWorkspace.hrWatches)).toEqual(keys(enMessages.vyWorkspace.hrWatches));
    const serialized = JSON.stringify([viMessages.vyWorkspace, enMessages.vyWorkspace]);
    expect(serialized).not.toMatch(/[–—]/);
  });
});
