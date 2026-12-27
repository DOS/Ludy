// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-5 (#12522, docs/plan/payroll.md section 45): mobile side of the cross-channel
// contract for Job & Pay Changes. apps/app/test/hr-stage43-cross-channel.test.tsx pins the same
// server watch ids and hrefs on web. The actions, MFA gate, cache purge triggers, 48 pt targets,
// and Global parity are covered in hr-stage43-job-pay-changes.test.ts.
import type { LudyClient } from '@ludy/client';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import { HR_JOB_PAY_CHANGE_MESSAGES } from '../src/screens/hr/i18n-job-pay-change.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { loadHrTodayJobPayWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  HR_JOB_PAY_CHANGE_WATCH_IDS,
  HR_OPS_PILLS,
  actionFeedItemTitleKey,
  mergeActionFeedWithJobPayWatches,
  projectJobPayChangeTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_SRC = join(REPO_ROOT, 'apps/mobile/src');
const VY_ONLY = /[Hh][oỏ]i Ly|Ask Ly|tr[oợ] l[yý] Ly|chatbot/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;

const WATCHES = [
  {
    id: 'hr-job-pay-change-pending-approval',
    titleKey: 'jobPayChangePendingApproval',
    href: '/hr/employees?tab=approvals&section=job_pay_changes',
    changeFilter: 'pending_approval',
    buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangePending',
    expectedBucket: 'attention',
  },
  {
    id: 'hr-job-pay-change-scheduled-due',
    titleKey: 'jobPayChangeScheduledDue',
    href: '/hr/employees?tab=directory&filter=scheduled_changes',
    changeFilter: 'scheduled',
    buttonLabelKey: 'hr.ops.feed.actions.openJobPayChangeScheduled',
    expectedBucket: 'within_7d',
  },
] as const;

const STAGE_43_MOBILE_FILES = [
  'screens/hr/HrJobPayChangeSection.tsx',
  'screens/hr/HrEmployeeTimelineSheet.tsx',
  'screens/hr/HrOpsPulseSection.tsx',
  'screens/hr/HrOpsCommandView.tsx',
  'screens/hr/HrPeopleDocsView.tsx',
  'screens/hr/HrWorkspaceScreen.tsx',
  'screens/hr/job-pay-change-model.ts',
  'screens/hr/job-pay-change-actions.ts',
  'screens/hr/hr-query-cache.ts',
  'screens/hr/ops-pulse-model.ts',
  'screens/hr/ops-pulse-actions.ts',
  'screens/hr/i18n-job-pay-change.ts',
  'screens/hr/i18n-ops-pulse.ts',
] as const;

function collectMobileSources(): Array<{ file: string; text: string }> {
  return readdirSync(MOBILE_SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(MOBILE_SRC, file), 'utf8') }));
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
    .map((match) => match[1] ?? '')
    .sort();
}

const mobileSources = collectMobileSources();

describe('Stage 43 S43-5: mobile cross-channel contract (#12522)', () => {
  it('routes exact server watch ids and hrefs cleanly to Mobile Ops Pulse views', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_JOB_PAY_CHANGE_WATCH_IDS).toEqual(WATCHES.map((w) => w.id));

    const todaySource = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const watch of WATCHES) {
      // Pin that the watch id, hrTitle key, and href belong to the same server item in today.ts.
      const at = todaySource.indexOf(`id: '${watch.id}'`);
      expect(at, watch.id).toBeGreaterThan(-1);
      const itemBlock = todaySource.slice(at, todaySource.indexOf('});', at));
      expect(itemBlock, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
      expect(itemBlock, watch.id).toContain(`href: '${watch.href}'`);

      // Server payload projection preserves id, href, count, and bucket (and falls back to the exact server href).
      const projected = projectJobPayChangeTodayWatches(
        [{ id: watch.id, app: 'hr', count: 2, severity: 'warn', href: watch.href }],
        '2027-01-01',
      );
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        id: watch.id,
        href: watch.href,
        count: 2,
        severity: 'warn',
        bucket: watch.expectedBucket,
      });

      const projectedFallbackHref = projectJobPayChangeTodayWatches(
        [{ id: watch.id, app: 'hr', count: 1, severity: 'warn' }],
        '2027-01-01',
      );
      expect(projectedFallbackHref[0]?.href).toBe(watch.href);

      // Action Feed navigation resolves to the exact mobile Job & Pay Change queue filter regardless of canOpenTeam.
      for (const canOpenTeam of [true, false]) {
        const target = resolveActionFeedNavigation(
          { id: watch.id, href: watch.href },
          { canOpenTeam },
        );
        expect(target).toEqual({
          kind: 'in-app-section',
          section: 'job-pay-change',
          changeFilter: watch.changeFilter,
          buttonLabelKey: watch.buttonLabelKey,
        });
      }

      // Watch title and action button keys resolve to distinct, non-empty vi/en strings without banned Ly chat labels.
      const titleKey = actionFeedItemTitleKey(watch.id);
      for (const key of [titleKey, watch.buttonLabelKey] as const) {
        const viText = tVi(key);
        const enText = tEn(key);
        expect(new Set([key, viText, enText]).size, key).toBe(3);
        expect(viText.trim().length, `${key}:vi`).toBeGreaterThan(0);
        expect(enText.trim().length, `${key}:en`).toBeGreaterThan(0);
        expect(viText, `${key}:vi`).not.toMatch(VY_ONLY);
        expect(enText, `${key}:en`).not.toMatch(VY_ONLY);
      }
    }

    // Scheduled-due watch classifies overdue vs within_7d deterministically against todayIso.
    const overdueProjected = projectJobPayChangeTodayWatches(
      [
        {
          id: 'hr-job-pay-change-scheduled-due',
          app: 'hr',
          count: 2,
          severity: 'block',
          dueAt: '2026-12-31T23:59:59+07:00',
          href: '/hr/employees?tab=directory&filter=scheduled_changes',
        },
        {
          id: 'hr-job-pay-change-pending-approval',
          app: 'hr',
          count: 0,
          severity: 'warn',
          href: '/hr/employees?tab=approvals&section=job_pay_changes',
        },
      ],
      '2027-01-01',
    );
    expect(overdueProjected).toHaveLength(1);
    expect(overdueProjected[0]).toMatchObject({
      id: 'hr-job-pay-change-scheduled-due',
      bucket: 'overdue',
      severity: 'critical',
      dueDate: '2026-12-31',
      count: 2,
    });

    // Server today.list payload loads cleanly through loadHrTodayJobPayWatches and merges into Ops Pulse counts.
    const todayList = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'hr-job-pay-change-pending-approval',
          app: 'hr',
          count: 3,
          severity: 'warn',
          href: '/hr/employees?tab=approvals&section=job_pay_changes',
        },
        {
          id: 'hr-job-pay-change-scheduled-due',
          app: 'hr',
          count: 2,
          severity: 'warn',
          dueAt: '2020-01-01T23:59:59+07:00',
          href: '/hr/employees?tab=directory&filter=scheduled_changes',
        },
        {
          id: 'unrelated-watch',
          app: 'hr',
          count: 9,
          severity: 'info',
          href: '/hr/employees',
        },
      ],
    });
    const fakeClient = { today: { list: todayList } } as unknown as LudyClient;
    const loaded = await loadHrTodayJobPayWatches({ client: fakeClient, isOffline: false });
    expect(todayList).toHaveBeenCalledTimes(1);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value.map((w) => w.id)).toEqual(WATCHES.map((w) => w.id));

    const merged = mergeActionFeedWithJobPayWatches(
      [],
      { total: 1, overdue: 0, within_7d: 1, days_8_15: 0, days_16_30: 0, attention: 0 },
      loaded.value,
    );
    expect(merged.items.map((item) => item.id)).toEqual(WATCHES.map((w) => w.id));
    expect(merged.bucketCounts.total).toBe(6);
    expect(merged.bucketCounts.attention).toBe(3);
    expect(merged.bucketCounts.overdue).toBe(2);

    // Offline guard skips RPC cleanly.
    const offlineOutcome = await loadHrTodayJobPayWatches({ client: fakeClient, isOffline: true });
    expect(offlineOutcome).toEqual({ ok: false, reason: 'offline' });
    expect(todayList).toHaveBeenCalledTimes(1);

    // Ops Pulse & Command View wire the watch feed directly into HrJobPayChangeSection's focusedFilter.
    const pulseSection = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsPulseSection.tsx'), 'utf8');
    const commandView = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsCommandView.tsx'), 'utf8');
    expect(pulseSection).toContain('todayJobPayWatchesQuery');
    expect(pulseSection).toContain('mergeActionFeedWithJobPayWatches');
    expect(pulseSection).toContain("navTarget.section === 'job-pay-change'");
    expect(pulseSection).toContain('onFocusJobPayChange({ filter: navTarget.changeFilter })');
    expect(commandView).toContain('<HrJobPayChangeSection');
    expect(commandView).toContain('focusedFilter={jobPayChangeFocusFilter}');
    expect(commandView).toContain('onFocusJobPayChange: handleFocusJobPayChange');
  });

  it('maintains complete vi and en i18n key and placeholder parity across Stage 43 mobile copy', () => {
    const dictionaries = [
      { name: 'HR_JOB_PAY_CHANGE_MESSAGES', dict: HR_JOB_PAY_CHANGE_MESSAGES },
      { name: 'HR_OPS_PULSE_MESSAGES', dict: HR_OPS_PULSE_MESSAGES },
    ] as const;

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const { name, dict } of dictionaries) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(viKeys.length, name).toBeGreaterThan(0);
      expect(enKeys, `${name} key parity`).toEqual(viKeys);

      for (const key of viKeys) {
        const viText = (dict.vi as Record<string, string>)[key] ?? '';
        const enText = (dict.en as Record<string, string>)[key] ?? '';
        expect(viText.trim().length, `${name}.${key}:vi non-empty`).toBeGreaterThan(0);
        expect(enText.trim().length, `${name}.${key}:en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(enText), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(viText),
        );
        expect(viText, `${name}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${name}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
      }
    }

    // Confirm both dictionaries are registered in the app translator.
    for (const sampleKey of [
      'hr.jobPay.title',
      'hr.jobPay.actions.approveMfa',
      'hr.ops.feed.items.hr-job-pay-change-pending-approval',
      'hr.ops.feed.items.hr-job-pay-change-scheduled-due',
      'hr.ops.feed.actions.openJobPayChangePending',
      'hr.ops.feed.actions.openJobPayChangeScheduled',
    ] satisfies readonly MessageKey[]) {
      expect(tVi(sampleKey), `${sampleKey}:vi`).not.toBe(sampleKey);
      expect(tEn(sampleKey), `${sampleKey}:en`).not.toBe(sampleKey);
    }
  });

  it('enforces accented and unaccented #1210 Vy-only guard across all Stage 43 mobile source and i18n files', () => {
    for (const phrase of ['Hỏi Ly', 'Hoi Ly', 'hỏi Ly', 'Ask Ly', 'trợ lý Ly', 'tro ly Ly', 'Chatbot']) {
      expect(phrase).toMatch(VY_ONLY);
    }

    for (const relPath of STAGE_43_MOBILE_FILES) {
      const source = mobileSources.find(({ file }) => file === relPath);
      expect(source, relPath).toBeDefined();
      const text = source?.text ?? '';
      // Comment lines may document the forbidden phrases; executable code and copy must never contain them.
      const nonCommentText = text.replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonCommentText, relPath).not.toMatch(VY_ONLY);
      expect(text, `${relPath} em-dash`).not.toMatch(/\u2014/);
    }

    for (const messages of [
      HR_JOB_PAY_CHANGE_MESSAGES.vi,
      HR_JOB_PAY_CHANGE_MESSAGES.en,
      HR_OPS_PULSE_MESSAGES.vi,
      HR_OPS_PULSE_MESSAGES.en,
    ]) {
      for (const [key, text] of Object.entries(messages)) {
        expect(text, key).not.toMatch(VY_ONLY);
      }
    }
  });

  it('forbids @ludy/kernel-contract, @ludy/l10n-vn, and any non-client workspace imports in apps/mobile/src/**', () => {
    expect(mobileSources.length).toBeGreaterThan(100);
    let clientImportCount = 0;

    for (const { file, text } of mobileSources) {
      const imported = [...text.matchAll(/(?:from|import|require)\s*\(?\s*['"](@ludy\/[^'"]+)['"]/g)]
        .map((match) => match[1] ?? '');
      clientImportCount += imported.filter((name) => name === '@ludy/client').length;
      const forbidden = imported.filter((name) => name !== '@ludy/client');
      expect(forbidden, file).toEqual([]);
    }

    expect(clientImportCount).toBeGreaterThan(0);
  });
});
