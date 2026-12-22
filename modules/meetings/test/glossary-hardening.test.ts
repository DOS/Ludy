// SPDX-License-Identifier: AGPL-3.0-only
// Glossary hardening (#10879): the deterministic clock and the actor gate. The locking and retention paths run against a real database in apps/kernel/test/meetings-glossary.db.test.ts.
import { describe, expect, it } from 'vitest';
import { clockNow, glossaryAdd, glossaryForMeeting, glossaryList, glossaryRemove, glossaryUpdate } from '../src/glossary.ts';

const trx = {} as never;

describe('glossary clockNow', () => {
  it('uses a finite ctx.now', () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    expect(clockNow({ trx, orgId: 'o', now })).toBe(now);
  });
  it('falls back to the wall clock for an invalid or missing ctx.now', () => {
    const before = Date.now();
    expect(clockNow({ trx, orgId: 'o', now: new Date(Number.NaN) }).getTime()).toBeGreaterThanOrEqual(before);
    expect(clockNow({ trx, orgId: 'o' }).getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe('glossary actor gate', () => {
  const mcpCtx = { trx, orgId: 'o', now: new Date(), actor: { type: 'user', userId: 'u', mcp: { kind: 'company' } }, audit: () => undefined } as never;
  const agentCtx = { trx, orgId: 'o', now: new Date(), actor: { type: 'agent' }, audit: () => undefined } as never;
  const handlers = [
    ['add', glossaryAdd, { term: 'x' }],
    ['update', glossaryUpdate, { termId: 'a', term: 'x' }],
    ['remove', glossaryRemove, { termId: 'a' }],
    ['list', glossaryList, {}],
    ['for_meeting', glossaryForMeeting, { meetingId: 'a' }],
  ] as const;
  for (const [name, def, input] of handlers) {
    it(`${name} refuses an MCP actor and a non-user actor with 403`, async () => {
      const h = (def as unknown as { handler: (c: never, i: unknown) => Promise<unknown> }).handler;
      await expect(h(mcpCtx, input)).rejects.toMatchObject({ status: 403 });
      await expect(h(agentCtx, input)).rejects.toMatchObject({ status: 403 });
    });
  }
});
