// SPDX-License-Identifier: AGPL-3.0-only
// "Hôm nay cần bạn" (#2383), unit part: kernel.today runs the reads that are registered, in the caller's own context,
// and merges, orders and checks what they answer. That each line's read scopes to the member is that line's own test;
// here the reads are stubs.
import { describe, expect, it } from 'vitest';
import { DomainError, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import { zTodayList } from '@ludy/kernel-contract';
import { TODAY_READS, todayQuery } from '@ludy/kernel';

const item = (over: Record<string, unknown> = {}) => ({
  kind: 'proposal',
  app: 'finance',
  id: 'a',
  title: { key: 'today.x' },
  href: '/ke-toan',
  ...over,
});

type Reads = Record<string, unknown | (() => never)>;

// A context whose query() answers from `reads`: a function throws, a missing name is QUERY_NOT_FOUND, an `absent` module is not_installed.
function contextOf(reads: Reads, absent: readonly string[] = [], asked: string[] = []): QueryContext {
  return {
    query: async (name: string): Promise<Lookup<unknown>> => {
      asked.push(name);
      const module = name.split('.')[0] as string;
      if (absent.includes(module)) return { status: 'not_installed', module };
      if (!(name in reads)) throw new DomainError('QUERY_NOT_FOUND', 404, `no query ${name}`);
      const answer = reads[name];
      if (typeof answer === 'function') (answer as () => never)();
      return { status: 'ok', value: answer };
    },
  } as unknown as QueryContext;
}

// The coworkers' names come from the org's agents (a database read, tested in today-coworkers.db.test.ts); here a stub answers.
const NAMES = { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' };
const run = (reads: Reads, options: { reads?: readonly string[]; absent?: readonly string[]; asked?: string[] } = {}) =>
  todayQuery({ coworkers: async () => NAMES, ...(options.reads ? { reads: options.reads } : {}) }).handler(contextOf(reads, options.absent, options.asked), {});

describe('kernel.today', () => {
  it('names the reads the lines agreed to expose and the cross-app rules of the kernel', () => {
    expect([...TODAY_READS]).toEqual(['finance.today', 'crm.today', 'projects.today', 'social.today', 'ads.today', 'sign.today', 'sign.obligations.today', 'hr.today', 'meetings.today.home', 'kernel.conversation.today', 'kernel.wake.today', 'kernel.signals.deal_without_invoice', 'kernel.signals.receivable_with_open_deal', 'kernel.signals.supplier_bank_changed', 'kernel.signals.conversation_unanswered']);
  });

  it('shows nothing when no read is registered yet, and when the modules are off', async () => {
    expect(await run({})).toEqual({ items: [], coworkers: NAMES, dropped: 0, truncated: 0, failed: 0 });
    expect(await run({}, { absent: ['finance', 'crm', 'projects', 'social', 'ads', 'sign', 'hr', 'meetings'] })).toEqual({ items: [], coworkers: NAMES, dropped: 0, truncated: 0, failed: 0 });
  });

  it('merges the reads that are registered, flags first, and skips the ones that are not', async () => {
    const asked: string[] = [];
    const result = await run(
      {
        'finance.today': [item({ id: 'p1', count: 3 }), item({ id: 'f1', kind: 'flag', severity: 'warn', href: '/ke-toan/so-cai' })],
        'kernel.conversation.today': [item({ app: 'conversations', kind: 'message', id: 'm1', href: '/hop-thu' })],
        'crm.today': [item({ app: 'crm', kind: 'deadline', id: 'd1', dueAt: '2026-11-03T09:00:00+07:00', href: '/crm/deals' })],
      },
      { asked },
    );
    expect(result.dropped).toBe(0);
    expect(result.items.map((i) => `${i.kind}:${i.app}:${i.id}`)).toEqual(['flag:finance:f1', 'proposal:finance:p1', 'message:conversations:m1', 'deadline:crm:d1']);
    // Every agreed read was asked, in order, with a not-yet-registered one skipped rather than failing the list.
    expect(asked).toEqual([...TODAY_READS]);
  });

  it('answers with the coworkers\' names beside the items, and no item carries one', async () => {
    const result = await run({ 'finance.today': [item({ id: 'a' })] });
    expect(result.coworkers).toEqual(NAMES);
    expect(zTodayList.safeParse(result).success).toBe(true);
    // A line that tries to name a coworker on its own item is dropped like any other extra field.
    const named = await run({ 'finance.today': [item({ id: 'x', coworker: 'Ly' })] });
    expect(named.items).toEqual([]);
    expect(named.dropped).toBe(1);
  });

  it('drops an item that does not match the shape, and counts it', async () => {
    const result = await run({
      'finance.today': [
        item({ id: 'ok' }),
        item({ id: 'bad-link', href: 'https://evil.example' }),
        item({ id: 'leak', customerName: 'Nguyễn Văn A' }),
        'not an item',
      ],
      'crm.today': { not: 'a list' },
    });
    expect(result.items.map((i) => i.id)).toEqual(['ok']);
    expect(result.dropped).toBe(4);
  });

  it('shows an item that two reads both answer once', async () => {
    const result = await run({ 'finance.today': [item({ id: 'same' })], 'social.today': [item({ id: 'same' }), item({ app: 'social', id: 'same' })] });
    expect(result.items.map((i) => `${i.app}:${i.id}`)).toEqual(['finance:same', 'social:same']);
  });

  it('cuts the merged list at 200, keeping the most urgent, and says how many it cut', async () => {
    const many = (app: string, n: number) => Array.from({ length: n }, (_, i) => item({ app, id: `${app}-${i}` }));
    const result = await run({ 'finance.today': [item({ kind: 'flag', severity: 'block', id: 'urgent' }), ...many('finance', 150)], 'crm.today': many('crm', 150) });
    expect(result.items).toHaveLength(200);
    expect(result.items[0]?.id).toBe('urgent');
    expect(result.truncated).toBe(101);
  });

  it('skips a line that refuses, and counts it, while a database error still fails the list', async () => {
    const result = await run({
      'finance.today': () => {
        throw new DomainError('FORBIDDEN', 403, 'no');
      },
      'crm.today': [item({ app: 'crm' })],
    });
    expect(result.items.map((i) => i.app)).toEqual(['crm']);
    expect(result.failed).toBe(1);
    await expect(
      run({
        'finance.today': () => {
          throw new Error('current transaction is aborted');
        },
      }),
    ).rejects.toThrow(/aborted/);
  });

  it('lets an error that is not a refusal fail the list, since the transaction may be unusable', async () => {
    await expect(
      run({
        'finance.today': () => {
          throw new Error('boom');
        },
      }),
    ).rejects.toThrow(/boom/);
  });

  it('is open to every role: each line decides what the member sees', () => {
    const query = todayQuery();
    expect(query.name).toBe('kernel.today');
    expect([...(query.access as string[])].sort()).toEqual(['admin', 'member', 'owner', 'viewer']);
  });

  it('skips disabled apps and cross-app signals before dispatching ctx.query (#8385)', async () => {
    const asked: string[] = [];
    const ctx = {
      ...contextOf(
        {
          'finance.today': [item({ app: 'finance', id: 'f1' })],
          'crm.today': [item({ app: 'crm', id: 'c1' })],
          'projects.today': [item({ app: 'projects', id: 'p1' })],
          'social.today': [item({ app: 'social', id: 's1' })],
          'kernel.signals.deal_without_invoice': [item({ app: 'crm', id: 'sig-1' })],
          'kernel.signals.receivable_with_open_deal': [item({ app: 'crm', id: 'sig-2' })],
          'kernel.signals.supplier_bank_changed': [item({ app: 'finance', id: 'sig-3' })],
          'kernel.signals.conversation_unanswered': [item({ app: 'conversations', id: 'sig-4' })],
        },
        [],
        asked,
      ),
      role: 'owner' as const,
      appEnabled: async (module: string) => module !== 'finance' && module !== 'social',
    } as unknown as QueryContext;

    const result = await todayQuery({ coworkers: async () => NAMES }).handler(ctx, {});
    expect(asked).not.toContain('finance.today');
    expect(asked).not.toContain('social.today');
    // Cross-app signals requiring finance are skipped without calling ctx.query.
    expect(asked).not.toContain('kernel.signals.deal_without_invoice');
    expect(asked).not.toContain('kernel.signals.receivable_with_open_deal');
    expect(asked).not.toContain('kernel.signals.supplier_bank_changed');
    // Enabled modules and crm-only signals still run.
    expect(asked).toContain('crm.today');
    expect(asked).toContain('projects.today');
    expect(asked).toContain('kernel.signals.conversation_unanswered');
    expect(result.items.map((i) => i.id).sort()).toEqual(['c1', 'p1', 'sig-4']);
  });

  it('skips sub-reads whose role gate excludes the caller before dispatching ctx.query (#8385)', async () => {
    const viewerAsked: string[] = [];
    const viewerCtx = {
      ...contextOf(
        {
          'finance.today': [item({ app: 'finance', id: 'f1' })],
          'crm.today': [item({ app: 'crm', id: 'c1' })],
        },
        [],
        viewerAsked,
      ),
      role: 'viewer' as const,
    } as unknown as QueryContext;

    const viewerResult = await todayQuery({ coworkers: async () => NAMES }).handler(viewerCtx, {});
    expect(viewerAsked).toEqual([
      'finance.today',
      'crm.today',
      'kernel.signals.deal_without_invoice',
      'kernel.signals.receivable_with_open_deal',
      'kernel.signals.supplier_bank_changed',
      'kernel.signals.conversation_unanswered',
    ]);
    expect(viewerResult.items.map((i) => i.id).sort()).toEqual(['c1', 'f1']);

    const memberAsked: string[] = [];
    const memberCtx = {
      ...contextOf(
        {
          'projects.today': [item({ app: 'projects', id: 'p1' })],
        },
        [],
        memberAsked,
      ),
      role: 'member' as const,
    } as unknown as QueryContext;

    await todayQuery({ coworkers: async () => NAMES }).handler(memberCtx, {});
    expect(memberAsked).not.toContain('ads.today');
    expect(memberAsked).toContain('projects.today');
    expect(memberAsked).toContain('social.today');
  });
});
