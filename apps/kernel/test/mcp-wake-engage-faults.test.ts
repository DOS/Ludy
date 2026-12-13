// SPDX-License-Identifier: AGPL-3.0-only
// A wake read that fails or no longer fits its contract is counted and logged by the read's name and the error's code, never silently dropped (#8201, C6). MODULE_OFF and a missing scope are the
// expected refusals and are not counted. No database: the runtime is a stub whose `query` answers by read name.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpWakeLinePlan } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { engageWakeFeed, noteWakeReadFault, resetWakeReadFaults, wakeReadFaultCounts } from '../src/mcp-wake-engage.ts';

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

  it('logs one line per read, kind and code in ten minutes, with no value in it', () => {
    const t0 = 1_000_000;
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0);
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0 + 60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(wakeReadFaultCounts()['crm.wake.facts|parse|CONTRACT']).toBe(2);
    noteWakeReadFault('crm.wake.facts', 'parse', 'CONTRACT', grant, t0 + 600_001);
    expect(warn).toHaveBeenCalledTimes(2);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('crm.wake.facts');
    expect(line).toContain(grant.grantId.slice(0, 8));
    expect(line).not.toContain(grant.orgId);
    expect(line).not.toContain(grant.userId);
  });
});
