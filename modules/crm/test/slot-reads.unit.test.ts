// SPDX-License-Identifier: AGPL-3.0-only
// The reads of one slots call that name hosts (#6556): a host's role, hours and busy time are read once for the whole call, however many event types name them.
import { describe, expect, it } from 'vitest';
import type { Interval, WorkingHours } from '@ludy/kernel-contract';
import { slotReads, type SlotReadLoaders } from '../src/agent.ts';

const ctx = { trx: {}, orgId: '00000000-0000-4000-8000-000000000001' } as never;
const HOURS = { timeZone: 'Asia/Ho_Chi_Minh', windows: [] } as unknown as WorkingHours;

function loaders() {
  const calls = { roles: [] as string[][], hours: [] as string[], busy: [] as Array<[string, number, number]> };
  const load: SlotReadLoaders = {
    roles: async (ids) => {
      calls.roles.push([...ids]);
      return ids.filter((id) => id !== 'gone').map((id) => ({ user_id: id, role: 'member' }));
    },
    hours: async (userId) => {
      calls.hours.push(userId);
      return { hours: HOURS };
    },
    busy: async (userId, from, to): Promise<Interval[]> => {
      calls.busy.push([userId, from.getTime(), to.getTime()]);
      return [{ start: from.getTime() + 1, end: from.getTime() + 2 }];
    },
  };
  return { calls, load };
}

describe('the reads of one slots call', () => {
  it('reads each host once for any number of event types, and a user with no membership has no role', async () => {
    const { calls, load } = loaders();
    const reads = slotReads(ctx, undefined, load);
    const first = await reads.rolesOf(['a', 'b', 'gone']);
    expect(first.get('a')).toBe('member');
    expect(first.get('gone')).toBeNull();
    await reads.rolesOf(['a', 'b', 'gone']);
    await reads.rolesOf(['b', 'c']);
    expect(calls.roles).toEqual([['a', 'b', 'gone'], ['c']]);
    await Promise.all([reads.hoursOf('a'), reads.hoursOf('a'), reads.hoursOf('b')]);
    await reads.hoursOf('a');
    expect(calls.hours).toEqual(['a', 'b']);
  });

  it("reads a host's busy time once for the widest window the call named, and as asked outside it", async () => {
    const { calls, load } = loaders();
    const reads = slotReads(ctx, { from: 1_000, to: 9_000 }, load);
    await reads.busyOf('a', new Date(1_000), new Date(4_000));
    await reads.busyOf('a', new Date(2_000), new Date(9_000));
    await reads.busyOf('a', new Date(1_500), new Date(3_000));
    expect(calls.busy).toEqual([['a', 1_000, 9_000]]);
    await reads.busyOf('b', new Date(5_000), new Date(6_000));
    expect(calls.busy[1]).toEqual(['b', 1_000, 9_000]);
    // Outside the window: read as asked (and kept for the narrower asks after it).
    await reads.busyOf('a', new Date(500), new Date(20_000));
    expect(calls.busy[2]).toEqual(['a', 500, 20_000]);
    await reads.busyOf('a', new Date(1_000), new Date(4_000));
    expect(calls.busy).toHaveLength(3);
  });
});
