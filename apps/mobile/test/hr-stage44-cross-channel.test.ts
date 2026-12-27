// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-5 (#12707, docs/plan/payroll.md Section 46): Mobile side of the cross-channel
// verification contract for Wave 2 Leave Calendar.
// Pins exact server watch IDs and hrefs against modules/hr/src/today.ts and ops-pulse-model.ts,
// asserts HR_OPS_PILLS invariance, locks strict zero forbidden workspace imports in apps/mobile/src/**,
// verifies 5-trigger cache purge for HR_LEAVE_CALENDAR_QUERY_PREFIX (gcTime: 0), offline 0-RPC guard,
// Global BHXH suppression, peer privacy, vi/en i18n parity, zero em/en dashes, and #1210 Vy-only guard.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import {
  HR_LEAVE_CALENDAR_GC_TIME_MS,
  HR_LEAVE_CALENDAR_QUERY_PREFIX,
  LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS,
  clearChildHrQueries,
  hrSelfLeavePreviewQueryKey,
  hrTeamLeaveCalendarAiStatusQueryKey,
  hrTeamLeaveCalendarBriefQueryKey,
  hrTeamLeaveCalendarReadQueryKey,
  purgeLeaveCalendarQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_LEAVE_CALENDAR_MESSAGES } from '../src/screens/hr/i18n-leave-calendar.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import {
  batchApproveCleanCalendarLeaveEntries,
  cancelOwnCalendarLeaveEntry,
  decideHrCalendarLeaveEntry,
  loadHrSelfLeavePreview,
  loadHrTeamLeaveCalendar,
  loadHrTeamLeaveCalendarAiStatus,
  requestHrTeamLeaveCalendarBrief,
} from '../src/screens/hr/leave-calendar-actions.ts';
import {
  leaveKindLabelKeyForPack,
  projectCalendarEntryForDisplay,
  shouldBumpCalendarEpochForPurgeTrigger,
  shouldShowVnBhxhFields,
  type HrTeamLeaveCalendarEntry,
} from '../src/screens/hr/leave-calendar-model.ts';
import { HR_LEAVE_REQUEST_KINDS } from '../src/screens/hr/leave-ot-model.ts';
import { loadHrTodayLeaveCalendarWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  HR_LEAVE_CALENDAR_WATCH_IDS,
  HR_OPS_PILLS,
  actionFeedItemTitleKey,
  mergeActionFeedWithJobPayWatches,
  projectLeaveCalendarTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_SRC = join(REPO_ROOT, 'apps/mobile/src');

const VY_ONLY = /[Hh][oỏ]i\s+Ly|Ask\s+Ly|tr[oợ]\s+l[yý]\s+Ly|chatbot/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;
const VN_BHXH_TERMS = /\bBHXH\b|bảo hiểm xã hội|social insurance/i;

const WATCHES = [
  {
    id: 'hr-leave-overlap-risk',
    titleKey: 'leaveOverlapRisk',
    href: '/hr/attendance?tab=approvals&view=leave-calendar',
    expectedBucketOnFutureDue: 'within_7d',
    buttonLabelKey: 'hr.ops.feed.actions.openTeamLeaveCalendar',
  },
  {
    id: 'hr-leave-pending-overdue',
    titleKey: 'leavePendingOverdue',
    href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
    expectedBucketOnFutureDue: 'overdue',
    buttonLabelKey: 'hr.ops.feed.actions.openTeamLeaveCalendar',
  },
] as const;

const STAGE_44_MOBILE_FILES = [
  'screens/hr/HrLeaveOtView.tsx',
  'screens/hr/HrOpsPulseSection.tsx',
  'screens/hr/HrPeopleDocsView.tsx',
  'screens/hr/HrTeamConsoleView.tsx',
  'screens/hr/HrTeamLeaveCalendarCard.tsx',
  'screens/hr/HrWorkspaceScreen.tsx',
  'screens/hr/hr-query-cache.ts',
  'screens/hr/i18n-leave-calendar.ts',
  'screens/hr/i18n-ops-pulse.ts',
  'screens/hr/leave-calendar-actions.ts',
  'screens/hr/leave-calendar-model.ts',
  'screens/hr/ops-pulse-actions.ts',
  'screens/hr/ops-pulse-model.ts',
] as const;

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';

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

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    indexes.push(pos);
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return indexes;
}

function makeCalendarEntry(
  overrides: Partial<HrTeamLeaveCalendarEntry> = {},
): HrTeamLeaveCalendarEntry {
  return {
    id: UUID_1,
    source: 'leave',
    legalEntityId: UUID_2,
    employeeId: UUID_3,
    employeeName: 'Nguyen Van An',
    departmentId: UUID_4,
    departmentName: 'Operations',
    workLocationId: UUID_5,
    startOn: '2026-06-10',
    endOn: '2026-06-11',
    days: '2',
    status: 'pending_l1',
    isSelf: false,
    kind: 'sickness_bhxh',
    reason: 'CONFIDENTIAL_MEDICAL_BHXH_C65_991',
    canAct: true,
    canApprove: true,
    canReject: true,
    canCancel: false,
    approvalStage: 'l1',
    isSelfBlocked: false,
    coverageBeforePct: 80,
    coverageAfterPct: 60,
    teammateOverlaps: [
      {
        requestId: UUID_2,
        source: 'leave',
        employeeId: UUID_4,
        employeeName: 'Tran Minh Binh',
        startOn: '2026-06-10',
        endOn: '2026-06-10',
      },
    ],
    ...overrides,
  };
}

const mobileSources = collectMobileSources();

describe('Stage 44 S44-5: mobile cross-channel contract (#12707)', () => {
  it('pins exact server watch IDs and hrefs against today.ts and ops-pulse-model.ts while keeping HR_OPS_PILLS invariant', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_LEAVE_CALENDAR_WATCH_IDS).toEqual(WATCHES.map((w) => w.id));

    const todaySource = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const watch of WATCHES) {
      // Both HR admin and L1/delegate emit the exact watch ID, hrTitle key, and deep-link href.
      const positions = findAllOccurrences(todaySource, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} emissions in today.ts`).toBe(2);
      for (const pos of positions) {
        const block = todaySource.slice(pos, todaySource.indexOf('});', pos));
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(`href: '${watch.href}'`);
      }

      // Projection preserves id, count, href, severity, bucket, and falls back to exact server href.
      const projected = projectLeaveCalendarTodayWatches(
        [
          {
            id: watch.id,
            app: 'hr',
            count: 2,
            severity: 'warn',
            dueAt: '2026-06-15T23:59:59+07:00',
            href: watch.href,
          },
        ],
        '2026-06-10',
      );
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        id: watch.id,
        href: watch.href,
        count: 2,
        severity: 'warn',
        bucket: watch.expectedBucketOnFutureDue,
      });

      const projectedFallback = projectLeaveCalendarTodayWatches(
        [{ id: watch.id, app: 'hr', count: 1, severity: 'block' }],
        '2026-06-10',
      );
      expect(projectedFallback[0]).toMatchObject({
        id: watch.id,
        href: watch.href,
        severity: 'critical',
      });

      // Action Feed navigation routes to the Team tab when permitted, or read-only attendance guidance otherwise.
      expect(resolveActionFeedNavigation({ id: watch.id, href: watch.href }, { canOpenTeam: true })).toEqual({
        kind: 'in-app',
        targetTab: 'team',
        buttonLabelKey: watch.buttonLabelKey,
      });
      expect(resolveActionFeedNavigation({ id: watch.id, href: watch.href }, { canOpenTeam: false })).toEqual({
        kind: 'web-only',
        guidanceKey: 'hr.ops.feed.guidance.attendance',
      });

      // Title and button copy resolve to distinct non-empty vi/en strings without banned Ly chat wording.
      const titleKey = actionFeedItemTitleKey(watch.id);
      for (const key of [titleKey, watch.buttonLabelKey] as const) {
        const viText = tVi(key);
        const enText = tEn(key);
        expect(new Set([key, viText, enText]).size, key).toBe(3);
        expect(viText.trim().length, `${key}:vi`).toBeGreaterThan(0);
        expect(enText.trim().length, `${key}:en`).toBeGreaterThan(0);
        expect(viText, `${key}:vi`).not.toMatch(VY_ONLY);
        expect(enText, `${key}:en`).not.toMatch(VY_ONLY);
        expect(viText, `${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
      }
    }

    // Zero-count and unrelated watches are filtered out cleanly.
    const filteredOut = projectLeaveCalendarTodayWatches(
      [
        { id: 'hr-leave-overlap-risk', app: 'hr', count: 0, severity: 'warn' },
        { id: 'unrelated-watch', app: 'hr', count: 5, severity: 'warn' },
      ],
      '2026-06-10',
    );
    expect(filteredOut).toEqual([]);

    // Online fetch via loadHrTodayLeaveCalendarWatches merges into Ops Pulse bucket counts cleanly.
    const todayList = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'hr-leave-overlap-risk',
          app: 'hr',
          count: 2,
          severity: 'warn',
          dueAt: '2099-06-15T23:59:59+07:00',
          href: '/hr/attendance?tab=approvals&view=leave-calendar',
        },
        {
          id: 'hr-leave-pending-overdue',
          app: 'hr',
          count: 3,
          severity: 'warn',
          dueAt: '2026-06-08T23:59:59+07:00',
          href: '/hr/attendance?tab=approvals&view=leave-calendar&filter=overdue',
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
    const loaded = await loadHrTodayLeaveCalendarWatches({ client: fakeClient, isOffline: false });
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
    expect(merged.bucketCounts.within_7d).toBe(3);
    expect(merged.bucketCounts.overdue).toBe(3);

    // Ops Pulse, Team Console, and People/Docs views mount the Stage 44 leave calendar & watches.
    const pulseSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsPulseSection.tsx'), 'utf8');
    const teamSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrTeamConsoleView.tsx'), 'utf8');
    const peopleSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrPeopleDocsView.tsx'), 'utf8');
    expect(pulseSource).toContain('todayLeaveCalendarWatchesQuery');
    expect(pulseSource).toContain('mergeActionFeedWithJobPayWatches');
    expect(teamSource).toContain('<HrTeamLeaveCalendarCard');
    expect(peopleSource).toContain('<HrTeamLeaveCalendarCard');
  });

  it('forbids @ludy/kernel-contract, @ludy/l10n-vn, and any non-client workspace imports in apps/mobile/src/**', () => {
    expect(mobileSources.length).toBeGreaterThan(100);
    let clientImportCount = 0;

    for (const { file, text } of mobileSources) {
      const imported = [
        ...text.matchAll(/(?:from|import|require)\s*\(?\s*['"](@ludy\/[^'"]+)['"]/g),
      ].map((match) => match[1] ?? '');
      clientImportCount += imported.filter((name) => name === '@ludy/client').length;
      const forbidden = imported.filter((name) => name !== '@ludy/client');
      expect(forbidden, file).toEqual([]);
    }

    expect(clientImportCount).toBeGreaterThan(0);
  });

  it('enforces 5-trigger cache purge for HR_LEAVE_CALENDAR_QUERY_PREFIX with gcTime: 0', () => {
    expect(HR_LEAVE_CALENDAR_QUERY_PREFIX).toEqual(['hr', 'leave-calendar']);
    expect(HR_LEAVE_CALENDAR_GC_TIME_MS).toBe(0);
    expect(LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    const serverUrl = 'https://app.ludy.vn';
    const orgSlug = 'demo-org';
    const userId = UUID_1;

    for (const trigger of LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS) {
      expect(shouldBumpCalendarEpochForPurgeTrigger(trigger), trigger).toBe(true);

      const qc = new QueryClient();
      const cancelSpy = vi.spyOn(qc, 'cancelQueries');
      const keys = [
        hrSelfLeavePreviewQueryKey(serverUrl, orgSlug, userId, '2026-06-10', '2026-06-10', 'annual_leave', '1'),
        hrTeamLeaveCalendarReadQueryKey(serverUrl, orgSlug, userId, '2026-06-08', '2026-06-21', 'two_week'),
        hrTeamLeaveCalendarAiStatusQueryKey(serverUrl, orgSlug, userId),
        hrTeamLeaveCalendarBriefQueryKey(serverUrl, orgSlug, userId, '2026-06-08', '2026-06-21'),
      ] as const;
      const unrelatedKey = ['other', 'keep', trigger] as const;

      for (const key of keys) {
        expect(key.slice(0, 2)).toEqual(['hr', 'leave-calendar']);
        qc.setQueryData(key, { sensitive: true });
      }
      qc.setQueryData(unrelatedKey, { ok: true });

      expect(purgeLeaveCalendarQueriesForTrigger(qc, trigger)).toBe(trigger);
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
      for (const key of keys) {
        expect(qc.getQueryData(key), `${trigger}:${key.join('.')}`).toBeUndefined();
      }
      expect(qc.getQueryData(unrelatedKey), `${trigger}:unrelated`).toEqual({ ok: true });
    }

    // clearChildHrQueries also purges Stage 44 leave-calendar caches cleanly.
    const sharedQc = new QueryClient();
    const previewKey = hrSelfLeavePreviewQueryKey(
      serverUrl,
      orgSlug,
      userId,
      '2026-06-10',
      '2026-06-10',
      'annual_leave',
    );
    sharedQc.setQueryData(previewKey, { sensitive: true });
    clearChildHrQueries(sharedQc, serverUrl, orgSlug, 'org-switch');
    expect(sharedQc.getQueryData(previewKey)).toBeUndefined();

    // Verify HrWorkspaceScreen wires all 5 purge triggers and screens enforce gcTime: 0.
    const workspaceSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrWorkspaceScreen.tsx'), 'utf8');
    for (const trigger of LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS) {
      expect(workspaceSource, `workspace trigger ${trigger}`).toContain(
        `purgeLeaveCalendarQueriesForTrigger(qc, '${trigger}')`,
      );
    }
    const cardSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrTeamLeaveCalendarCard.tsx'), 'utf8');
    const leaveOtSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrLeaveOtView.tsx'), 'utf8');
    expect(cardSource).toContain('gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS');
    expect(leaveOtSource).toContain('gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS');
  });

  it('enforces offline 0-RPC guard across every Stage 44 mobile action wrapper and watch loader', async () => {
    const spies = {
      preview: vi.fn(),
      cancel: vi.fn(),
      read: vi.fn(),
      aiStatus: vi.fn(),
      brief: vi.fn(),
      approveL1: vi.fn(),
      approveFinal: vi.fn(),
      reject: vi.fn(),
      batchDecide: vi.fn(),
      todayList: vi.fn(),
    };

    const offlineClient = {
      hr: {
        self: { leave: { preview: spies.preview, cancel: spies.cancel } },
        team: {
          leaveCalendar: {
            read: spies.read,
            aiStatus: spies.aiStatus,
            brief: spies.brief,
          },
        },
        leaveRequests: {
          approveL1: spies.approveL1,
          approveFinal: spies.approveFinal,
          reject: spies.reject,
        },
        approvals: { batchDecide: spies.batchDecide },
      },
      today: { list: spies.todayList },
    } as unknown as LudyClient;

    const deps = { client: offlineClient, isOffline: true };
    const cleanEntry = makeCalendarEntry({
      teammateOverlaps: [],
      coverageAfterPct: 85,
    });

    const outcomes = await Promise.all([
      loadHrSelfLeavePreview(deps, {
        startOn: '2026-06-10',
        endOn: '2026-06-10',
        kind: 'annual_leave',
        days: '1',
      }),
      loadHrTeamLeaveCalendar(deps, {
        startOn: '2026-06-08',
        endOn: '2026-06-21',
        viewMode: 'two_week',
      }),
      loadHrTeamLeaveCalendarAiStatus(deps),
      requestHrTeamLeaveCalendarBrief(deps, {
        startOn: '2026-06-08',
        endOn: '2026-06-21',
        lang: 'vi',
        checksOnly: true,
      }),
      decideHrCalendarLeaveEntry(deps, { entry: cleanEntry, decision: 'approve' }),
      batchApproveCleanCalendarLeaveEntries(deps, { entries: [cleanEntry] }),
      cancelOwnCalendarLeaveEntry(deps, UUID_1),
      loadHrTodayLeaveCalendarWatches(deps),
    ]);

    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'offline' });
    }
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, `offline 0-RPC spy ${name}`).not.toHaveBeenCalled();
    }
  });

  it('enforces Global BHXH suppression and defense-in-depth peer privacy on Mobile', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    // Global pack hides VN BHXH inputs for all leave kinds and resolves neutral Sick / Parental labels.
    for (const kind of HR_LEAVE_REQUEST_KINDS) {
      expect(shouldShowVnBhxhFields(kind, 'global'), `global:${kind}`).toBe(false);
      const expectedVnShow = kind === 'sickness_bhxh' || kind === 'maternity_bhxh';
      expect(shouldShowVnBhxhFields(kind, 'vn'), `vn:${kind}`).toBe(expectedVnShow);

      const globalKey = leaveKindLabelKeyForPack(kind, 'global');
      expect(tEn(globalKey), `global:en:${kind}`).not.toMatch(VN_BHXH_TERMS);
      expect(tVi(globalKey), `global:vi:${kind}`).not.toMatch(VN_BHXH_TERMS);
    }
    expect(tEn(leaveKindLabelKeyForPack('sickness_bhxh', 'global'))).toBe('Sick Leave');
    expect(tEn(leaveKindLabelKeyForPack('maternity_bhxh', 'global'))).toBe('Parental Leave');

    // HrLeaveOtView wires Global BHXH suppression for inputs, submission payload, and history badges.
    const leaveOtSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrLeaveOtView.tsx'), 'utf8');
    expect(leaveOtSource).toContain('shouldShowVnBhxhFields(leaveKind, localizationPack)');
    expect(leaveOtSource).toContain('leaveKindLabelKeyForPack(');
    expect(leaveOtSource).toContain("if (localizationPack !== 'vn')");
    expect(leaveOtSource).toContain("localizationPack === 'vn' && item.hospitalDischargeOn");
    expect(leaveOtSource).toContain("localizationPack === 'vn' && item.bhxhCertificateNo");

    // Defense-in-depth peer privacy strips kind, reason, approval controls, and overlaps for staff_peer.
    const hostilePeer = makeCalendarEntry({
      isSelf: false,
      canCancel: true,
      kind: 'sickness_bhxh',
      reason: 'CONFIDENTIAL_MEDICAL_BHXH_C65_991',
    });
    const projectedPeer = projectCalendarEntryForDisplay(hostilePeer, 'staff_peer');
    expect(projectedPeer.kind).toBeNull();
    expect(projectedPeer.reason).toBeNull();
    expect(projectedPeer.canAct).toBe(false);
    expect(projectedPeer.canApprove).toBe(false);
    expect(projectedPeer.canReject).toBe(false);
    expect(projectedPeer.canCancel).toBe(false);
    expect(projectedPeer.approvalStage).toBeNull();
    expect(projectedPeer.isSelfBlocked).toBe(false);
    expect(projectedPeer.coverageBeforePct).toBeNull();
    expect(projectedPeer.coverageAfterPct).toBeNull();
    expect(projectedPeer.teammateOverlaps).toEqual([]);

    // Own pending request keeps canCancel=true while still stripping sensitive fields for staff_peer.
    const ownPending = makeCalendarEntry({ isSelf: true, canCancel: true });
    const projectedOwn = projectCalendarEntryForDisplay(ownPending, 'staff_peer');
    expect(projectedOwn.canCancel).toBe(true);
    expect(projectedOwn.canApprove).toBe(false);
    expect(projectedOwn.reason).toBeNull();

    // Manager capability keeps detail intact and HrTeamLeaveCalendarCard routes entries through projection.
    const projectedManager = projectCalendarEntryForDisplay(hostilePeer, 'l1_manager');
    expect(projectedManager.kind).toBe('sickness_bhxh');
    expect(projectedManager.canApprove).toBe(true);
    const cardSource = readFileSync(join(MOBILE_SRC, 'screens/hr/HrTeamLeaveCalendarCard.tsx'), 'utf8');
    expect(cardSource).toContain('projectCalendarEntryForDisplay(entry, data.viewerCapability)');
  });

  it('maintains vi/en i18n parity, zero em/en dashes, and #1210 Vy-only guard across Stage 44 mobile copy and sources', () => {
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

    const dictionaries = [
      { name: 'HR_LEAVE_CALENDAR_MESSAGES', dict: HR_LEAVE_CALENDAR_MESSAGES },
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
        expect(viText.trim().length, `${name}.${key}:vi`).toBeGreaterThan(0);
        expect(enText.trim().length, `${name}.${key}:en`).toBeGreaterThan(0);
        expect(extractPlaceholders(enText), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(viText),
        );
        expect(viText, `${name}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${name}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText, `${name}.${key}:vi vy-only`).not.toMatch(VY_ONLY);
        expect(enText, `${name}.${key}:en vy-only`).not.toMatch(VY_ONLY);
      }
    }

    // Confirm Stage 44 mobile keys are registered in the app translator.
    for (const sampleKey of [
      'hr.leaveCalendar.card.title',
      'hr.leaveCalendar.ly.humanApprovalNote',
      'hr.leaveCalendar.kinds.global.sickness_bhxh',
      'hr.leaveCalendar.kinds.global.maternity_bhxh',
      'hr.ops.feed.items.hr-leave-overlap-risk',
      'hr.ops.feed.items.hr-leave-pending-overdue',
      'hr.ops.feed.actions.openTeamLeaveCalendar',
    ] satisfies readonly MessageKey[]) {
      expect(tVi(sampleKey), `${sampleKey}:vi`).not.toBe(sampleKey);
      expect(tEn(sampleKey), `${sampleKey}:en`).not.toBe(sampleKey);
    }

    // Scan all Stage 44 mobile source files for #1210 Vy-only violations and em/en dashes.
    for (const relPath of STAGE_44_MOBILE_FILES) {
      const source = mobileSources.find(({ file }) => file === relPath);
      expect(source, relPath).toBeDefined();
      const text = source?.text ?? '';
      const nonCommentText = text.replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonCommentText, `${relPath} vy-only`).not.toMatch(VY_ONLY);
      expect(text, `${relPath} dash`).not.toMatch(EM_OR_EN_DASH);
    }
  });
});
