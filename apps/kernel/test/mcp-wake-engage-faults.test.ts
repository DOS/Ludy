// SPDX-License-Identifier: AGPL-3.0-only
// A wake read that fails or no longer fits its contract is counted and logged by the read's name and the error's code, never silently dropped (#8201, C6). MODULE_OFF and a missing scope are the
// expected refusals and are not counted. No database: the runtime is a stub whose `query` answers by read name.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpWakeLinePlan } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { WAKE_FAULT_LOG_MAX_ENTRIES, engageWakeFeed, noteWakeReadFault, resetWakeReadFaults, wakeFaultLogCacheSize, wakeReadFaultCounts } from '../src/mcp-wake-engage.ts';

const plan = {
  kind: 'company',
  scopes: ['ludy.read', 'ludy.engage.write', 'ludy.social.draft', 'ludy.ads.draft'],
  appsOff: [],
  unansweredHours: 4,
  replyWindowHours: 3,
  quoteDays: 5,
} as unknown as McpWakeLinePlan;
const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
const runtimeOf = (answer: (name: string) => unknown): Runtime => ({ query: async (name: string) => answer(name) }) as unknown as Runtime;

describe('wake read faults', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetWakeReadFaults();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('counts a refused read and a shape that does not fit, by read name and code', async () => {
    const feed = engageWakeFeed(
      runtimeOf((name) => {
        if (name === 'kernel.wake.conversations') throw new DomainError('VALIDATION', 422, 'refused');
        return {};
      }),
    );
    await feed.read(grant, plan);
    const counts = wakeReadFaultCounts();
    expect(counts['kernel.wake.conversations|refused|VALIDATION']).toBe(1);
    expect(counts['crm.wake.facts|parse|CONTRACT']).toBe(1);
    expect(counts['social.wake.facts|parse|CONTRACT']).toBe(1);
    expect(counts['email.mcp.campaigns|parse|CONTRACT']).toBe(1);
    expect(counts['ads.wake.autoboost_refusals|parse|CONTRACT']).toBe(1);
    expect(counts['ads.wake.autopilot|parse|CONTRACT']).toBe(1);
  });

  it('counts an answer of nothing and an Ads answer without its list, and accepts an empty list', async () => {
    await engageWakeFeed(runtimeOf((name) => (name === 'ads.mcp.flags' ? {} : null))).read(grant, plan);
    expect(wakeReadFaultCounts()['kernel.wake.conversations|parse|EMPTY']).toBe(1);
    expect(wakeReadFaultCounts()['ads.mcp.flags|parse|CONTRACT']).toBe(1);
    resetWakeReadFaults();
    await engageWakeFeed(runtimeOf((name) => (name === 'ads.mcp.flags' ? { flags: [] } : null))).read(grant, plan);
    expect(wakeReadFaultCounts()['ads.mcp.flags|parse|CONTRACT']).toBeUndefined();
  });

  it('does not count an app that is off, a module not installed or a grant without the scope', async () => {
    const feed = engageWakeFeed(
      runtimeOf((name) => {
        throw new DomainError(name.startsWith('crm.') ? 'MODULE_OFF' : name.startsWith('social.') ? 'QUERY_NOT_FOUND' : 'MCP_WAKE_SCOPE', 403, 'not available');
      }),
    );
    await feed.read(grant, plan);
    expect(wakeReadFaultCounts()).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  it('throttles logs per (grant, read, kind, code) over ten minutes without hiding faults on other grants, and bounds cache memory (#8428)', () => {
    const t0 = 1_000_000;
    const otherGrant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0);
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0 + 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    // A second grant hitting the same fault is NOT hidden behind the first grant's 10-minute throttle.
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', otherGrant, t0 + 60_000);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(wakeReadFaultCounts()['crm.wake.facts|parse|CONTRACT']).toBe(3);
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0 + 600_001);
    expect(warn).toHaveBeenCalledTimes(3);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('crm.wake.facts');
    expect(line).toContain(grant.grantId.slice(0, 8));
    expect(line).not.toContain(grant.orgId);
    expect(line).not.toContain(grant.userId);

    // Bounded cache: inserting more distinct grants than WAKE_FAULT_LOG_MAX_ENTRIES evicts old entries.
    resetWakeReadFaults();
    for (let i = 0; i < WAKE_FAULT_LOG_MAX_ENTRIES + 25; i += 1) {
      noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', { orgId: grant.orgId, grantId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, userId: grant.userId }, t0 + i);
    }
    expect(wakeFaultLogCacheSize()).toBeLessThanOrEqual(WAKE_FAULT_LOG_MAX_ENTRIES);
  });

  it('persists wake read faults and clears them on recovery via kernel.conversation.wake_read_faults_record (#8428)', async () => {
    const execCalls: Array<{ name: string; input: { failed: unknown[]; succeeded: string[] } }> = [];
    let activeCount = 0;
    let shouldFail = true;
    const rt = {
      query: async (name: string) => {
        if (name === 'crm.wake.facts') {
          if (shouldFail) throw new DomainError('VALIDATION', 422, 'bad');
          return { quoteSteps: [], bookingsTomorrow: [], bookingsNoShow: [], quietCustomers: [] };
        }
        throw new DomainError('MODULE_OFF', 403, 'off');
      },
      execute: async (name: string, input: { failed: unknown[]; succeeded: string[] }) => {
        execCalls.push({ name, input });
        activeCount = input.failed.length;
        return { changed: true, activeCount };
      },
    } as unknown as Runtime;
    const feed = engageWakeFeed(rt);
    await feed.read(grant, plan);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.name).toBe('kernel.conversation.wake_read_faults_record');
    expect(execCalls[0]?.input.failed).toEqual([{ read: 'crm.wake.facts', kind: 'refused', code: 'VALIDATION' }]);

    // Once healthy, one recovery call clears persisted faults and subsequent healthy sweeps skip the write.
    shouldFail = false;
    await feed.read(grant, plan);
    expect(execCalls).toHaveLength(2);
    expect(execCalls[1]?.input.failed).toEqual([]);
    expect(execCalls[1]?.input.succeeded).toContain('crm.wake.facts');
    await feed.read(grant, plan);
    expect(execCalls).toHaveLength(2);
  });
});
