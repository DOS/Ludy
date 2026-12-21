// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Vy tab: Today Brief deterministic fallback, DOS Claw #11002 status resolution,
// strict Vy-only policy (gm only), SSE stream parsing/reduction, and org-switch/sign-out cache wipe.

import { describe, expect, it, vi } from 'vitest';
import { wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  VY_COWORKER_KEY,
  applyVyStreamEvent,
  buildTodayBriefSummary,
  buildVyThreadEventsPath,
  buildVyThreadInterruptPath,
  buildVyThreadMessagesPath,
  buildVyThreadsPath,
  canUseVy,
  countTodayItems,
  createInitialVyChatState,
  extractVyEntitlement,
  parseVySseText,
  replayVyEventsToChatState,
  resolveVyChatStatus,
  timeOfDayGreetingPeriod,
  wipeVyAndMessengerQueries,
  type TodayItem,
  type VyCoworkerEntitlement,
} from '../src/screens/vy/model.ts';

function makeTodayItem(overrides: Partial<TodayItem> = {}): TodayItem {
  return {
    kind: 'proposal',
    app: 'finance',
    id: 'item-1',
    title: { key: 'today.finance.proposals' },
    href: '/ke-toan',
    ...overrides,
  };
}

function makeVyEntitlement(overrides: Partial<VyCoworkerEntitlement> = {}): VyCoworkerEntitlement {
  return {
    id: 'ent-1',
    coworkerKey: 'gm',
    status: 'active',
    externalAgentId: 'agent-vy-1',
    externalGrantId: 'grant-vy-1',
    updatedAt: '2026-12-21T00:00:00Z',
    updatedBy: 'user-1',
    ...overrides,
  };
}

describe('mobile Vy Today Brief deterministic model', () => {
  it('computes empty summary deterministically when no items exist', () => {
    const brief = buildTodayBriefSummary([], { now: new Date('2026-12-21T08:30:00') });
    expect(brief.hasItems).toBe(false);
    expect(brief.totalCount).toBe(0);
    expect(brief.urgentCount).toBe(0);
    expect(brief.topItems).toEqual([]);
    expect(brief.period).toBe('morning');
  });

  it('orders urgent flags first, excludes annotations from count and topItems, and slices to maxItems', () => {
    const items: TodayItem[] = [
      makeTodayItem({ id: 'deadline-1', kind: 'deadline', app: 'hr', dueAt: '2026-12-22T09:00:00Z' }),
      makeTodayItem({ id: 'proposal-1', kind: 'proposal', app: 'finance', count: 3, amount: '5000000' }),
      makeTodayItem({ id: 'flag-warn', kind: 'flag', app: 'crm', severity: 'warn', count: 2 }),
      makeTodayItem({ id: 'flag-block', kind: 'flag', app: 'finance', severity: 'block', count: 1 }),
      makeTodayItem({
        id: 'flag-annotates',
        kind: 'flag',
        app: 'finance',
        severity: 'warn',
        count: 3,
        annotates: 'proposal',
      }),
      makeTodayItem({ id: 'msg-1', kind: 'message', app: 'conversations', count: 4 }),
    ];

    expect(countTodayItems(items)).toBe(11);

    const brief = buildTodayBriefSummary(items, { maxItems: 3, now: new Date('2026-12-21T15:00:00') });
    expect(brief.period).toBe('afternoon');
    expect(brief.hasItems).toBe(true);
    expect(brief.totalCount).toBe(11);
    expect(brief.urgentCount).toBe(3);
    expect(brief.topItems.map((i) => i.id)).toEqual(['flag-block', 'flag-warn', 'proposal-1']);
    expect(brief.kindCounts).toEqual({ flag: 3, proposal: 3, message: 4, deadline: 1 });
  });

  it('resolves greeting period for morning, afternoon, and evening', () => {
    expect(timeOfDayGreetingPeriod(new Date('2026-12-21T09:00:00'))).toBe('morning');
    expect(timeOfDayGreetingPeriod(new Date('2026-12-21T14:00:00'))).toBe('afternoon');
    expect(timeOfDayGreetingPeriod(new Date('2026-12-21T20:00:00'))).toBe('evening');
  });
});

describe('mobile Vy chat status resolution (#11002 parity)', () => {
  it('unlocks Vy chat when DOS Claw relayEnabled === true even if legacy aiMeter.aiOn === false', () => {
    const status = resolveVyChatStatus({
      canUseVy: true,
      permissionsLoaded: true,
      aiMeter: { aiOn: false, state: 'ok' },
      relayEnabled: true,
      vyEntitlement: makeVyEntitlement(),
    });
    expect(status).toBe('ready');
  });

  it('returns aiOff when relayEnabled is not true and aiMeter.aiOn === false', () => {
    const status = resolveVyChatStatus({
      canUseVy: true,
      permissionsLoaded: true,
      aiMeter: { aiOn: false, state: 'ok' },
      relayEnabled: undefined,
      vyEntitlement: makeVyEntitlement(),
    });
    expect(status).toBe('aiOff');
  });

  it('strictly enforces noPermission, killSwitch, budgetStop, oauthRequired, unconfigured, and coworkerInactive', () => {
    expect(
      resolveVyChatStatus({
        canUseVy: false,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement(),
      }),
    ).toBe('noPermission');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement(),
        errorCode: 'KILL_SWITCH_ON',
      }),
    ).toBe('killSwitch');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'stop' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement(),
      }),
    ).toBe('budgetStop');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement(),
        errorCode: 'OAUTH_IDENTITY_REQUIRED',
      }),
    ).toBe('oauthRequired');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: false,
        vyEntitlement: makeVyEntitlement(),
      }),
    ).toBe('unconfigured');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement({ status: 'disabled' }),
      }),
    ).toBe('coworkerInactive');

    expect(
      resolveVyChatStatus({
        canUseVy: true,
        permissionsLoaded: true,
        aiMeter: { aiOn: true, state: 'ok' },
        relayEnabled: true,
        vyEntitlement: makeVyEntitlement({ coworkerKey: 'finance' }),
      }),
    ).toBe('coworkerInactive');
  });

  it('checks vy.use permission helper accurately', () => {
    expect(canUseVy(['vy.use', 'finance.read'])).toBe(true);
    expect(canUseVy(['finance.read'])).toBe(false);
    expect(canUseVy(undefined)).toBe(false);
  });
});

describe('mobile Vy-only coworker policy (DESIGN.md 1.1)', () => {
  it('pins coworker key strictly to gm and ignores non-gm entitlements', () => {
    expect(VY_COWORKER_KEY).toBe('gm');
    const coworkers: VyCoworkerEntitlement[] = [
      makeVyEntitlement({ id: 'e-ly', coworkerKey: 'finance' }),
      makeVyEntitlement({ id: 'e-dy', coworkerKey: 'sales' }),
      makeVyEntitlement({ id: 'e-uy', coworkerKey: 'marketing' }),
    ];
    expect(extractVyEntitlement(coworkers)).toBeUndefined();

    const withVy = [...coworkers, makeVyEntitlement({ id: 'e-vy', coworkerKey: 'gm' })];
    expect(extractVyEntitlement(withVy)?.id).toBe('e-vy');

    expect(buildVyThreadsPath('org-1')).toBe('/api/orgs/org-1/coworkers/gm/threads');
    expect(buildVyThreadEventsPath('org-1', 't-1')).toBe('/api/orgs/org-1/coworkers/gm/threads/t-1/events');
    expect(buildVyThreadMessagesPath('org-1', 't-1')).toBe('/api/orgs/org-1/coworkers/gm/threads/t-1/messages');
    expect(buildVyThreadInterruptPath('org-1', 't-1')).toBe('/api/orgs/org-1/coworkers/gm/threads/t-1/interrupt');
  });
});

describe('mobile Vy SSE parser and stream reducer', () => {
  it('parses SSE frames and reduces deltas, snapshots, final messages, and idle state', () => {
    const rawSse = [
      'event: session.status_running',
      'data: {"type":"session.status_running","sessionId":"s-1","runId":"r-1"}',
      '',
      'event: agent.message_delta',
      'data: {"type":"agent.message_delta","sessionId":"s-1","messageId":"m-1","delta":"Xin "}',
      '',
      'event: agent.message_delta',
      'data: {"type":"agent.message_delta","sessionId":"s-1","messageId":"m-1","delta":"chào"}',
      '',
      'event: agent.message',
      'data: {"type":"agent.message","sessionId":"s-1","messageId":"m-1","role":"coworker","text":"Xin chào!"}',
      '',
      'event: session.status_idle',
      'data: {"type":"session.status_idle","sessionId":"s-1","runId":"r-1"}',
      '',
    ].join('\n');

    const events = parseVySseText(rawSse);
    expect(events).toHaveLength(5);

    const state = replayVyEventsToChatState(events);
    expect(state.running).toBe(false);
    expect(state.streamingText).toBe('');
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      id: 'm-1',
      role: 'coworker',
      text: 'Xin chào!',
      tainted: true,
    });
  });

  it('commits streamed text on idle if no final agent.message arrived and handles session.error', () => {
    let state = createInitialVyChatState();
    state = applyVyStreamEvent(state, {
      type: 'agent.message_snapshot',
      sessionId: 's-1',
      messageId: 'm-2',
      text: 'Báo cáo hôm nay',
    });
    state = applyVyStreamEvent(state, {
      type: 'session.status_idle',
      sessionId: 's-1',
      runId: 'r-2',
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.text).toBe('Báo cáo hôm nay');
    expect(state.messages[0]?.tainted).toBe(true);

    const errored = applyVyStreamEvent(state, {
      type: 'session.error',
      sessionId: 's-1',
      code: 'AI_BUDGET_EXHAUSTED',
      message: 'Budget reached',
      retryable: false,
    });
    expect(errored.streamError).toEqual({
      code: 'AI_BUDGET_EXHAUSTED',
      message: 'Budget reached',
      retryable: false,
    });
  });
});

describe('mobile Vy and Messenger cache isolation on org switch and sign-out', () => {
  it('removes both vy and messenger query caches on org switch', () => {
    const removed: Array<readonly unknown[]> = [];
    wipeVyAndMessengerQueries((filter) => {
      removed.push(filter.queryKey);
    });
    expect(removed).toEqual([['vy'], ['messenger']]);
  });

  it('clears the full QueryClient cache on sign-out via wipeLocalMobileData', async () => {
    const clearQueryCache = vi.fn();
    const clearDeploymentAi = vi.fn();
    const noop = vi.fn(async () => undefined);
    await wipeLocalMobileData({
      clearQueryCache,
      clearApprovalsCache: noop,
      clearContactsCache: noop,
      clearConversationsCache: noop,
      clearMeetingsCache: noop,
      clearCaptureQueue: noop,
      clearDeploymentAi,
    });
    expect(clearQueryCache).toHaveBeenCalledTimes(1);
    expect(clearDeploymentAi).toHaveBeenCalledTimes(1);
  });
});
