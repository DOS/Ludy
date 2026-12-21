// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 31A Slice 3 (#10137): Metered @Vy Mobile Daily Brief card,
// (serverUrl, orgId, userId) encrypted offline cache, sign-out & org-switch wipe,
// VI/EN i18n parity, Vy-only branding, >=48px quick actions, and AI-off/tainted states.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  briefAiStateHintKey,
  briefPriorityGroupLabelKey,
  briefRiskBadgeLabelKey,
  briefRiskBadgeTone,
  briefSourceBadgeKey,
  createTeamworkBriefCache,
  isVyBriefAvailableForRole,
  loadTeamworkDailyBriefFromServer,
  selectBriefQuickActions,
  toCachedTeamworkDailyBriefSnapshot,
  type CachedTeamworkDailyBriefSnapshot,
  type TeamworkDailyBriefApiResult,
} from '../src/screens/teamwork/brief-cache.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import { SERVER, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';

function makeApiBrief(overrides: Partial<TeamworkDailyBriefApiResult> = {}): TeamworkDailyBriefApiResult {
  return {
    asOfDate: '2026-07-15',
    timeZone: 'Asia/Ho_Chi_Minh',
    language: 'vi',
    aiState: 'used',
    source: 'ai',
    tainted: true,
    title: 'Tóm tắt công việc hôm nay (15/07/2026)',
    bullets: [
      'Tổng quan: 1 việc quá hạn, 2 việc hôm nay và 1 cảnh báo rủi ro.',
      'Ưu tiên xử lý: Gọi nhà cung cấp xác nhận đơn hàng.',
    ],
    markdown: '# Tóm tắt công việc hôm nay (15/07/2026)',
    counts: {
      overdueCount: 1,
      todayCount: 2,
      next7Count: 3,
      openTodoCount: 4,
      openTaskCount: 2,
      riskAlertCount: 1,
      blockingAlertCount: 1,
    },
    topPriorities: [
      {
        id: '01950000-0000-7000-8000-000000000701',
        kind: 'todo',
        title: 'Gọi nhà cung cấp xác nhận đơn hàng',
        group: 'overdue',
        overdue: true,
        dueOn: '2026-07-14',
        projectName: null,
      },
    ],
    riskBadges: [{ kind: 'retainer_alert', severity: 'block', count: 1 }],
    notesAvailable: true,
    truncated: false,
    ...overrides,
  };
}

function makeCachedSnapshot(
  overrides: Partial<Omit<CachedTeamworkDailyBriefSnapshot, 'v'>> = {},
): Omit<CachedTeamworkDailyBriefSnapshot, 'v'> {
  return {
    ...toCachedTeamworkDailyBriefSnapshot(
      {
        serverUrl: SERVER,
        orgId: ORG_A_ID,
        orgSlug: 'acme-co',
        userId: USER_1_ID,
      },
      makeApiBrief(),
      1_700_000_000_000,
    ),
    ...overrides,
  };
}

describe('Teamwork @Vy Mobile Daily Brief (Wave 31A Slice 3, #10137)', () => {
  it('enforces (serverUrl, orgId, userId) isolation on encrypted brief cache and verified slug loads', async () => {
    const store = memoryStore();
    const cache = createTeamworkBriefCache(store);

    const saved = await cache.save(makeCachedSnapshot());
    expect(saved).toBe(true);

    const loaded = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(loaded).not.toBeNull();
    expect(loaded?.title).toContain('15/07/2026');
    expect(loaded?.source).toBe('ai');
    expect(loaded?.tainted).toBe(true);
    expect(loaded?.topPriorities).toHaveLength(1);
    expect(loaded?.riskBadges).toEqual([{ kind: 'retainer_alert', severity: 'block', count: 1 }]);

    // Cross-org, cross-user, cross-server loads MUST fail closed (null).
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID })).toBeNull();
    expect(await cache.load({ serverUrl: 'https://other.ludy.test', orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();

    // Verified slug offline load succeeds only for exact matching triple.
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID)).not.toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'other-co', USER_1_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();
  });

  it('rejects stale-epoch writes after clear() and supports clearScope()', async () => {
    const store = memoryStore();
    const cache = createTeamworkBriefCache(store);

    const beforeEpoch = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(beforeEpoch);

    // Write carrying stale epoch must be ignored.
    const staleSaved = await cache.save(makeCachedSnapshot(), { expectedEpoch: beforeEpoch });
    expect(staleSaved).toBe(false);
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();

    // Fresh epoch write succeeds and clearScope wipes only matching scope.
    const freshEpoch = cache.epoch();
    expect(await cache.save(makeCachedSnapshot(), { expectedEpoch: freshEpoch })).toBe(true);
    await cache.clearScope({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID });
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).not.toBeNull();
    await cache.clearScope({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();
  });

  it('wipes teamworkBriefCache on wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkBriefCache = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkCache: vi.fn(async () => undefined),
      clearTeamworkBriefCache,
      clearTeamworkCaptureQueue: vi.fn(async () => undefined),
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkBriefCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      ...deps,
      signOut: vi.fn(async () => undefined),
    });
    expect(clearTeamworkBriefCache).toHaveBeenCalledTimes(2);
  });

  it('wires teamworkBriefCache clearing into App.tsx (org switch & sign-out), AccountPrivacyScreen.tsx, and runtime.ts', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const appSource = readFileSync(join(root, 'App.tsx'), 'utf8');
    const privacySource = readFileSync(join(root, 'screens', 'account', 'AccountPrivacyScreen.tsx'), 'utf8');
    const runtimeSource = readFileSync(join(root, 'runtime.ts'), 'utf8');

    expect(runtimeSource).toContain('createTeamworkBriefCache(secureKeyValue)');
    expect(appSource).toContain('void teamworkBriefCache.clear()');
    expect(appSource).toContain('clearTeamworkBriefCache: () => teamworkBriefCache.clear()');
    expect(privacySource).toContain('clearTeamworkBriefCache: () => teamworkBriefCache.clear()');
  });

  it('enforces strictly Vy branding, >=48px targets, and zero console.* or UUIDs in VyDailyBriefCard.tsx', () => {
    const root = join(import.meta.dirname, '..', 'src');
    const cardSource = readFileSync(join(root, 'screens', 'teamwork', 'VyDailyBriefCard.tsx'), 'utf8');
    const cacheSource = readFileSync(join(root, 'screens', 'teamwork', 'brief-cache.ts'), 'utf8');

    for (const src of [cardSource, cacheSource]) {
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
    expect(cardSource).toContain('minHeight: 48');
    expect(cardSource).toContain('SecondaryButton');
    expect(cardSource).toContain("accessibilityRole=\"button\"");
    expect(cardSource).toContain('accessibilityState={{ expanded }}');
    expect(cardSource).toContain('briefQuery.isLoading');
    expect(cardSource).not.toContain('briefQuery.isPending');
  });

  it('keeps full VI/EN parity with identical placeholders and zero em/en dashes for all brief keys', () => {
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter((k) => k.startsWith('teamwork.brief.'));
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter((k) => k.startsWith('teamwork.brief.'));
    expect(viKeys.length).toBeGreaterThanOrEqual(20);
    expect(viKeys).toEqual(enKeys);

    const placeholders = (text: string) => [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of viKeys) {
      const viText = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enText = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viText), `placeholders ${key}`).toEqual(placeholders(enText));
      expect(viText, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `coworker chat button violation vi ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });

  it('maps roles, AI/deterministic badges, risk tones, quick actions, and RPC outcomes cleanly', async () => {
    expect(isVyBriefAvailableForRole('owner')).toBe(true);
    expect(isVyBriefAvailableForRole('admin')).toBe(true);
    expect(isVyBriefAvailableForRole('member')).toBe(true);
    expect(isVyBriefAvailableForRole('viewer')).toBe(false);
    expect(isVyBriefAvailableForRole(null)).toBe(false);

    expect(briefSourceBadgeKey('ai', true)).toBe('teamwork.brief.badgeAi');
    expect(briefSourceBadgeKey('deterministic', false)).toBe('teamwork.brief.badgeDeterministic');
    expect(briefSourceBadgeKey('ai', false)).toBe('teamwork.brief.badgeDeterministic');

    expect(briefAiStateHintKey('used')).toBe('teamwork.brief.taintedNotice');
    expect(briefAiStateHintKey('off')).toBe('teamwork.brief.stateOff');
    expect(briefAiStateHintKey('paused')).toBe('teamwork.brief.statePaused');
    expect(briefAiStateHintKey('budget')).toBe('teamwork.brief.stateBudget');
    expect(briefAiStateHintKey('busy')).toBe('teamwork.brief.stateBusy');
    expect(briefAiStateHintKey('unavailable')).toBe('teamwork.brief.stateUnavailable');
    expect(briefAiStateHintKey('forbidden')).toBe('teamwork.brief.stateForbidden');
    expect(briefAiStateHintKey('empty')).toBeNull();

    expect(briefRiskBadgeLabelKey('retainer_alert')).toBe('teamwork.brief.risk.retainerAlert');
    expect(briefRiskBadgeLabelKey('cost_margin_alert')).toBe('teamwork.brief.risk.costMarginAlert');
    expect(briefRiskBadgeTone('block')).toBe('danger');
    expect(briefRiskBadgeTone('warn')).toBe('warn');

    expect(briefPriorityGroupLabelKey('overdue', true)).toBe('teamwork.summary.overdue');
    expect(briefPriorityGroupLabelKey('today', false)).toBe('teamwork.summary.today');
    expect(briefPriorityGroupLabelKey('next7', false)).toBe('teamwork.summary.next7');
    expect(briefPriorityGroupLabelKey('none', false)).toBe('teamwork.brief.priorityOpen');

    expect(
      selectBriefQuickActions({ hasFocusToday: true, hasAlertsHandler: true, hasApprovalsHandler: true }),
    ).toEqual(['focus-today', 'open-alerts', 'open-approvals']);
    expect(
      selectBriefQuickActions({ hasFocusToday: true, hasAlertsHandler: false, hasApprovalsHandler: true }),
    ).toEqual(['focus-today', 'open-approvals']);

    const okClient = {
      projects: {
        mobile: {
          daily_brief: vi.fn(async () => makeApiBrief()),
        },
      },
    } as unknown as Pick<LudyClient, 'projects'>;
    const okOutcome = await loadTeamworkDailyBriefFromServer(okClient, {
      language: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(okOutcome.ok).toBe(true);

    for (const errPayload of [
      Object.assign(new Error('disabled'), { status: 403, data: { code: 'MODULE_DISABLED' } }),
      Object.assign(new Error('module off'), { status: 404, data: { code: 'MODULE_OFF' } }),
      Object.assign(new Error('uninstalled'), { status: 404, data: { code: 'NOT_FOUND' } }),
    ]) {
      const disabledClient = {
        projects: {
          mobile: {
            daily_brief: vi.fn(async () => {
              throw errPayload;
            }),
          },
        },
      } as unknown as Pick<LudyClient, 'projects'>;
      const disabledOutcome = await loadTeamworkDailyBriefFromServer(disabledClient, {
        language: 'en',
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(disabledOutcome.ok).toBe(false);
      if (!disabledOutcome.ok) {
        expect(disabledOutcome.kind).toBe('module-disabled');
      }
    }

    const onKernelError = vi.fn();
    const unauthClient = {
      projects: {
        mobile: {
          daily_brief: vi.fn(async () => {
            throw Object.assign(new Error('unauth'), { status: 401, data: { code: 'UNAUTHENTICATED' } });
          }),
        },
      },
    } as unknown as Pick<LudyClient, 'projects'>;
    const unauthOutcome = await loadTeamworkDailyBriefFromServer(unauthClient, {
      language: 'vi',
      timeZone: 'Asia/Ho_Chi_Minh',
      onKernelError,
    });
    expect(unauthOutcome.ok).toBe(false);
    if (!unauthOutcome.ok) {
      expect(unauthOutcome.kind).toBe('auth');
    }
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });
});
