// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Teamwork Onboarding SOP parity (Wave 34D Slice 2, Refs #10692):
// model wrappers, optimistic acknowledgement, member-visible onboarding alerts,
// encrypted cache scoping & wipe, touch-target/screen wiring, and VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  createTeamworkCache,
  type CachedOnboardingSopPack,
} from '../src/screens/teamwork/cache.ts';
import {
  TEAMWORK_MESSAGES_EN,
  TEAMWORK_MESSAGES_VI,
} from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  acknowledgeOnboardingSopOnServer,
  applyOnboardingSopAcknowledgedToAlertsSnapshot,
  applyOnboardingSopAcknowledgedToMyWorkSnapshot,
  buildOnboardingSopAlertsFromPacks,
  countPendingOnboardingSopItems,
  countProjectAlerts,
  loadMyOnboardingPacksFromServer,
  loadProjectAlertsFromServer,
  type ProjectAlertsClient,
  type TodayListApiResult,
} from '../src/screens/teamwork/model.ts';
import { SERVER, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';

function makePack(): CachedOnboardingSopPack {
  return {
    assignmentId: '01950000-0000-7000-8000-000000000601',
    packId: '01950000-0000-7000-8000-000000000602',
    title: 'Sales Week 1 Pack',
    roleLabel: 'Sales',
    dueOn: '2026-12-31',
    totalItems: 2,
    requiredItems: 2,
    acknowledgedCount: 0,
    requiredAcknowledgedCount: 0,
    outdatedCount: 1,
    pendingCount: 1,
    completed: false,
    items: [
      {
        noteId: '01950000-0000-7000-8000-000000000701',
        title: 'Refund Policy SOP',
        position: 0,
        required: true,
        currentRevision: 2,
        acknowledgedRevision: 1,
        status: 'outdated',
      },
      {
        noteId: '01950000-0000-7000-8000-000000000702',
        title: 'Lead Handoff SOP',
        position: 1,
        required: true,
        currentRevision: 1,
        acknowledgedRevision: null,
        status: 'pending',
      },
    ],
  };
}

describe('mobile Teamwork Onboarding SOP model & alerts (#10692)', () => {
  it('loads pending onboarding packs, builds alerts, and applies 1-tap optimistic acknowledgement', async () => {
    const pack = makePack();
    const myPending = vi.fn(async () => ({
      packs: [
        {
          ...pack,
          description: null,
          assignedAt: '2026-12-18T00:00:00.000Z',
          items: pack.items.map((item) => ({
            ...item,
            acknowledgedAt: item.acknowledgedRevision ? '2026-12-10T00:00:00.000Z' : null,
          })),
        },
      ],
    }));

    const loaded = await loadMyOnboardingPacksFromServer({
      client: { notes: { onboardingPacks: { myPending } } },
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value).toHaveLength(1);
    expect(countPendingOnboardingSopItems(loaded.value)).toBe(2);

    const alerts = buildOnboardingSopAlertsFromPacks(loaded.value);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]?.status).toBe('outdated');
    expect(alerts[1]?.status).toBe('pending');

    const acknowledge = vi.fn(async ({ noteId, revision }: { noteId: string; revision?: number }) => ({
      noteId,
      acknowledgedRevision: revision ?? 2,
      acknowledgedAt: '2026-12-20T09:00:00.000Z',
    }));
    const ackRes = await acknowledgeOnboardingSopOnServer({
      client: { notes: { sop: { acknowledge } } },
      noteId: pack.items[0]!.noteId,
      revision: 2,
    });
    expect(ackRes.ok).toBe(true);
    expect(acknowledge).toHaveBeenCalledWith({
      noteId: pack.items[0]!.noteId,
      revision: 2,
    });

    const nextMyWork = applyOnboardingSopAcknowledgedToMyWorkSnapshot(
      {
        v: 1,
        serverUrl: SERVER,
        orgId: ORG_A_ID,
        orgSlug: 'acme',
        userId: USER_1_ID,
        timeZone: 'Asia/Ho_Chi_Minh',
        savedAt: 1000,
        todos: [],
        tasks: [],
        tasksTruncated: false,
        projectsAvailable: true,
        noSeatHint: false,
        onboardingPacks: loaded.value,
      },
      pack.items[0]!.noteId,
      2,
    );
    expect(countPendingOnboardingSopItems(nextMyWork.onboardingPacks)).toBe(1);
    expect(nextMyWork.onboardingPacks?.[0]?.requiredAcknowledgedCount).toBe(1);

    const nextAlerts = applyOnboardingSopAcknowledgedToAlertsSnapshot(
      {
        v: 1,
        serverUrl: SERVER,
        orgId: ORG_A_ID,
        orgSlug: 'acme',
        userId: USER_1_ID,
        cachedRole: 'member',
        savedAt: 1000,
        isManagerScoped: false,
        alertsAvailable: true,
        truncated: false,
        todayAlerts: [],
        deliverableAlerts: [],
        retainerAlerts: [],
        overloadAlerts: [],
        onboardingSopAlerts: alerts,
      },
      pack.items[0]!.noteId,
      2,
    );
    expect(nextAlerts.onboardingSopAlerts).toHaveLength(1);
    expect(countProjectAlerts(nextAlerts, { isManagerScoped: false })).toBe(1);
  });

  it('includes onboardingSopAlerts in member-scoped loadProjectAlertsFromServer while stripping manager-only alerts', async () => {
    const pack = makePack();
    const todayResult: TodayListApiResult = {
      items: [
        {
          id: 't1',
          app: 'projects',
          kind: 'flag',
          severity: 'warn',
          title: { key: 'projects.budgetWarning', params: { pct: 85 } },
          amount: '1500000',
          currency: 'VND',
          href: '/projects/p1',
        },
      ],
      coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
      dropped: 0,
      truncated: 0,
      failed: 0,
    };

    const client: ProjectAlertsClient = {
      today: { list: vi.fn(async () => todayResult) },
      projects: {
        portfolioOverview: vi.fn(async () => ({
          asOfDate: '2026-12-20',
          projects: [],
          owners: [],
          workload: [],
          totals: {
            projectCount: 0,
            onTrackCount: 0,
            atRiskCount: 0,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 0,
            completedTasks: 0,
            overdueTasks: 0,
          },
          canWrite: true,
          truncated: false,
        })),
        portal: { linkList: vi.fn() },
      },
      notes: {
        onboardingPacks: {
          myPending: vi.fn(async () => ({
            packs: [
              {
                ...pack,
                description: null,
                assignedAt: '2026-12-18T00:00:00.000Z',
                items: pack.items.map((item) => ({
                  ...item,
                  acknowledgedAt: null,
                })),
              },
            ],
          })),
        },
      },
    };

    const res = await loadProjectAlertsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme',
      userId: USER_1_ID,
      now: () => 2000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.todayAlerts).toHaveLength(0);
    expect(res.value.onboardingSopAlerts).toHaveLength(2);
    expect(countProjectAlerts(res.value, { isManagerScoped: false })).toBe(2);
  });
});

describe('mobile Teamwork encrypted cache scoping & wipe for Onboarding SOPs (#10692)', () => {
  it('persists onboardingPacks and onboardingSopAlerts scoped by org/user and wipes cleanly on disconnect', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);
    const pack = makePack();
    const alerts = buildOnboardingSopAlertsFromPacks([pack]);

    const savedWork = await cache.save({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      savedAt: 5000,
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
      onboardingPacks: [pack],
    });
    expect(savedWork).toBe(true);

    const savedAlerts = await cache.saveAlerts({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme',
      userId: USER_1_ID,
      cachedRole: 'member',
      savedAt: 5000,
      isManagerScoped: false,
      alertsAvailable: true,
      truncated: false,
      todayAlerts: [],
      deliverableAlerts: [],
      retainerAlerts: [],
      overloadAlerts: [],
      onboardingSopAlerts: alerts,
    });
    expect(savedAlerts).toBe(true);

    const loadedWork = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(loadedWork?.onboardingPacks).toHaveLength(1);
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID }),
    ).toBeNull();
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID }),
    ).toBeNull();

    const loadedAlerts = await cache.loadAlerts({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      userId: USER_1_ID,
    });
    expect(loadedAlerts?.onboardingSopAlerts).toHaveLength(2);

    const noopAsync = async () => undefined;
    const baseWipeDeps = {
      clearQueryCache: () => undefined,
      clearApprovalsCache: noopAsync,
      clearContactsCache: noopAsync,
      clearConversationsCache: noopAsync,
      clearMeetingsCache: noopAsync,
      clearCaptureQueue: noopAsync,
      clearDeploymentAi: () => undefined,
      clearTeamworkCache: () => cache.clear(),
    };

    await wipeLocalMobileData(baseWipeDeps);
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();
    expect(
      await cache.loadAlerts({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();

    await cache.save({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      savedAt: 6000,
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
      onboardingPacks: [pack],
    });
    await disconnectDeviceAndWipe({
      ...baseWipeDeps,
      signOut: noopAsync,
    });
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();
  });
});

describe('mobile Teamwork Onboarding SOP screen wiring & i18n parity (#10692)', () => {
  it('wires 1-tap acknowledge in MyWorkMobileView, ProjectsAlertsView, and TeamworkWorkspaceScreen with >=48px targets', () => {
    const myWorkSrc = readFileSync(
      new URL('../src/screens/teamwork/MyWorkMobileView.tsx', import.meta.url),
      'utf8',
    );
    const alertsSrc = readFileSync(
      new URL('../src/screens/teamwork/ProjectsAlertsView.tsx', import.meta.url),
      'utf8',
    );
    const workspaceSrc = readFileSync(
      new URL('../src/screens/teamwork/TeamworkWorkspaceScreen.tsx', import.meta.url),
      'utf8',
    );
    const themeSrc = readFileSync(new URL('../src/ui/theme.ts', import.meta.url), 'utf8');

    expect(myWorkSrc).toContain('onAcknowledgeSop');
    expect(myWorkSrc).toContain("t('teamwork.onboarding.ackButton'");
    expect(alertsSrc).toContain('onAcknowledgeSop');
    expect(alertsSrc).toContain("t('teamwork.alerts.sectionOnboardingSops'");
    expect(workspaceSrc).toContain('handleAcknowledgeOnboardingSop');
    expect(workspaceSrc).toContain('loadMyOnboardingPacksFromServer');
    expect(themeSrc).toContain('minHeight: 48');
  });

  it('maintains VI/EN parity with zero em/en dashes for all onboarding i18n keys', () => {
    const onboardingKeys = (
      Object.keys(TEAMWORK_MESSAGES_VI) as Array<keyof typeof TEAMWORK_MESSAGES_VI>
    ).filter((k) => k.startsWith('teamwork.onboarding.') || k === 'teamwork.alerts.sectionOnboardingSops');
    expect(onboardingKeys.length).toBeGreaterThanOrEqual(15);
    for (const key of onboardingKeys) {
      const viVal = TEAMWORK_MESSAGES_VI[key];
      const enVal = TEAMWORK_MESSAGES_EN[key];
      expect(viVal).toBeTruthy();
      expect(enVal).toBeTruthy();
      expect(viVal).not.toMatch(/[—–]/);
      expect(enVal).not.toMatch(/[—–]/);
    }
  });
});
