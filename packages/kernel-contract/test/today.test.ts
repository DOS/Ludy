// SPDX-License-Identifier: AGPL-3.0-only
// The "Hôm nay cần bạn" item shape (#2383) every line's read returns.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  TODAY_APPS,
  TODAY_KINDS,
  isTodayAnnotation,
  sortTodayItems,
  todayCount,
  todayCoworkerKey,
  todayCurrency,
  weeklyShownByDefault,
  zFinanceCashFlows,
  zSocialPublishedCount,
  zTaskDoneCount,
  zTodayItem,
  zTodayItemBase,
  zTodayCoworkers,
  zTodayItems,
  zTodayList,
  zTodayWeekly,
  zWeeklyFigures,
  type TodayItem,
} from '../src/today.ts';

const item = (over: Record<string, unknown> = {}) => ({
  kind: 'proposal',
  app: 'finance',
  id: 'vendor-group:7f3a',
  title: { key: 'today.finance.proposals', params: { vendor: 'Phú Thịnh', n: 3 } },
  href: '/ke-toan/de-xuat?entity=1',
  ...over,
});

describe('TodayItem', () => {
  it('takes the smallest item and the fullest one', () => {
    expect(zTodayItem.safeParse(item()).success).toBe(true);
    const full = item({
      kind: 'deadline',
      count: 3,
      amount: '1250000.50',
      currency: 'USD',
      dueAt: '2026-11-03T09:00:00+07:00',
      severity: 'warn',
    });
    const parsed = zTodayItem.parse(full);
    expect(parsed).toEqual(full);
    // The type is the parsed shape.
    const typed: TodayItem = parsed;
    expect(typed.amount).toBe('1250000.50');
  });

  it('knows the four kinds and the ten apps', () => {
    expect([...TODAY_KINDS]).toEqual(['proposal', 'flag', 'message', 'deadline']);
    expect([...TODAY_APPS]).toEqual(['finance', 'crm', 'notes', 'projects', 'social', 'ads', 'conversations', 'sign', 'hr', 'meetings']);
    for (const kind of TODAY_KINDS) expect(zTodayItem.safeParse(item({ kind })).success, kind).toBe(true);
    for (const app of TODAY_APPS) expect(zTodayItem.safeParse(item({ app })).success, app).toBe(true);
    expect(zTodayItem.safeParse(item({ kind: 'task' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ app: 'kernel' })).success).toBe(false);
  });

  it('keeps the title a key with params, never rendered text', () => {
    expect(zTodayItem.safeParse(item({ title: 'Duyệt 3 đề xuất' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: '' } })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'today.x', params: { n: true } } })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'today.x' } })).success).toBe(true);
  });

  it('holds money as a decimal string in an ISO 4217 currency, VND when absent', () => {
    expect(zTodayItem.safeParse(item({ amount: 1250000 })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ amount: '12,5' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ amount: '-100' })).success).toBe(true);
    expect(zTodayItem.safeParse(item({ amount: '100', currency: 'usd' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ amount: '100', currency: 'VN' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ currency: 'USD' })).success, 'a currency with no amount').toBe(false);
    expect(todayCurrency(zTodayItem.parse(item({ amount: '100' })))).toBe('VND');
    expect(todayCurrency(zTodayItem.parse(item({ amount: '100', currency: 'USD' })))).toBe('USD');
  });

  it('wants an ISO date-time, a positive whole count and a known severity', () => {
    expect(zTodayItem.safeParse(item({ dueAt: '2026-11-03T09:00:00Z' })).success).toBe(true);
    expect(zTodayItem.safeParse(item({ dueAt: '2026-11-03' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ count: 0 })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ count: 1.5 })).success).toBe(false);
    for (const severity of ['info', 'warn', 'block']) expect(zTodayItem.safeParse(item({ severity })).success, severity).toBe(true);
    expect(zTodayItem.safeParse(item({ severity: 'high' })).success).toBe(false);
  });

  it('links only to a path inside the app', () => {
    for (const href of ['/', '/crm/deals/1', '/ke-toan?entity=3&tab=proposals']) expect(zTodayItem.safeParse(item({ href })).success, href).toBe(true);
    for (const href of ['/crm?next=%2F%2Fx#top', '/ke-toan/hóa-đơn?entity=3']) expect(zTodayItem.safeParse(item({ href })).success, href).toBe(true);
    for (const href of ['', 'crm/deals', '//evil.example/x', 'https://evil.example', 'javascript:alert(1)', '/a b']) {
      expect(zTodayItem.safeParse(item({ href })).success, href).toBe(false);
    }
  });

  it('refuses a link a browser would read as off-site or that hides what it is', () => {
    // A backslash is a slash to a browser: `/\evil.example` is `//evil.example`.
    for (const href of ['/\\evil.example', '/\\\\evil', '/a\\b', '/a\tb', '/a\nb', '/a\u0000b', '/a​b', '/a‮b', '/a b', `/${'x'.repeat(2000)}`]) {
      expect(zTodayItem.safeParse(item({ href })).success, JSON.stringify(href)).toBe(false);
    }
  });

  it('refuses a field it does not know instead of dropping it', () => {
    expect(zTodayItem.safeParse(item({ customerName: 'Nguyễn Văn A' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'today.x', text: 'Duyệt' } })).success).toBe(false);
  });

  it('applies the currency rule to the item, and the base object is there for a line to extend', () => {
    const issue = zTodayItem.safeParse(item({ currency: 'USD' }));
    expect(issue.success).toBe(false);
    expect(issue.error?.issues[0]?.path).toEqual(['currency']);
    expect(zTodayItemBase.extend({ extra: z.string() }).safeParse(item({ extra: 'x' })).success).toBe(true);
  });

  it('keeps the lengths in bounds', () => {
    expect(zTodayItem.safeParse(item({ id: '' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ id: 'x'.repeat(201) })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'k'.repeat(201) } })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'k', params: { '': 'x' } } })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ title: { key: 'k', params: { p: 'x'.repeat(501) } } })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ dueAt: '2026-11-03T09:00:00+0700' })).success, 'an offset needs its colon').toBe(false);
    expect(zTodayItem.safeParse(item({ dueAt: '2026-11-03T09:00:00.250Z' })).success).toBe(true);
    expect(zTodayItems.safeParse([item(), item({ href: 'https://evil.example' })]).success).toBe(false);
  });

  it('needs kind, app, id, title and href', () => {
    for (const field of ['kind', 'app', 'id', 'title', 'href']) {
      const rest: Record<string, unknown> = item();
      delete rest[field];
      expect(zTodayItem.safeParse(rest).success, field).toBe(false);
    }
  });

  it('takes a list of items and caps its length', () => {
    expect(zTodayItems.safeParse([item(), item({ id: 'b' })]).success).toBe(true);
    expect(zTodayItems.safeParse(Array.from({ length: 201 }, (_, i) => item({ id: String(i) }))).success).toBe(false);
  });
});

describe('sortTodayItems', () => {
  const parsed = (over: Record<string, unknown>): TodayItem => zTodayItem.parse(item(over));
  const order = (items: TodayItem[]) => sortTodayItems(items).map((i) => i.id);

  it('groups by kind with flags first, then proposals, messages and deadlines', () => {
    const items = [parsed({ id: 'd', kind: 'deadline' }), parsed({ id: 'm', kind: 'message' }), parsed({ id: 'p', kind: 'proposal' }), parsed({ id: 'f', kind: 'flag' })];
    expect(order(items)).toEqual(['f', 'p', 'm', 'd']);
  });

  it('puts the more severe first in a group, then the nearer due date, then the larger count', () => {
    const items = [
      parsed({ id: 'info', kind: 'flag', severity: 'info' }),
      parsed({ id: 'none', kind: 'flag' }),
      parsed({ id: 'block', kind: 'flag', severity: 'block' }),
      parsed({ id: 'warn', kind: 'flag', severity: 'warn' }),
      parsed({ id: 'late', kind: 'deadline', dueAt: '2026-11-09T00:00:00Z' }),
      parsed({ id: 'soon', kind: 'deadline', dueAt: '2026-11-03T00:00:00Z' }),
      parsed({ id: 'undated', kind: 'deadline' }),
      parsed({ id: 'big', kind: 'proposal', count: 9 }),
      parsed({ id: 'small', kind: 'proposal', count: 2 }),
    ];
    expect(order(items)).toEqual(['block', 'warn', 'info', 'none', 'big', 'small', 'soon', 'late', 'undated']);
  });

  it('does not depend on the order the reads answered in, and does not change its input', () => {
    const items = [parsed({ id: 'b', app: 'crm' }), parsed({ id: 'a', app: 'finance' }), parsed({ id: 'c', app: 'finance' })];
    const copy = [...items];
    expect(order(items)).toEqual(order([...items].reverse()));
    expect(items).toEqual(copy);
  });

  it('is the shape of the list answer, with the coworkers\' names and a count of dropped items', () => {
    const coworkers = { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' };
    expect(zTodayList.safeParse({ items: [item()], coworkers, dropped: 0, truncated: 0, failed: 0 }).success).toBe(true);
    expect(zTodayList.safeParse({ items: [], coworkers, dropped: -1, truncated: 0, failed: 0 }).success).toBe(false);
    // The names are part of the answer: a list without them, or with an empty or extra one, is refused.
    expect(zTodayList.safeParse({ items: [], dropped: 0, truncated: 0, failed: 0 }).success).toBe(false);
    expect(zTodayCoworkers.safeParse({ ...coworkers, finance: '' }).success).toBe(false);
    expect(zTodayCoworkers.safeParse({ ...coworkers, system: 'Hy' }).success).toBe(false);
  });

  // Vy plan C1a (#3265): the coworker of an item is the coworker of its app.
  it('names the coworker of each app: Ly finance, Dy crm and conversations, Uy social and ads, Vy for the rest', () => {
    expect(todayCoworkerKey('finance')).toBe('finance');
    expect(todayCoworkerKey('crm')).toBe('sales');
    expect(todayCoworkerKey('conversations')).toBe('sales');
    expect(todayCoworkerKey('social')).toBe('marketing');
    expect(todayCoworkerKey('ads')).toBe('marketing');
    expect(todayCoworkerKey('notes')).toBe('gm');
    expect(todayCoworkerKey('projects')).toBe('gm');
    expect(todayCoworkerKey('sign')).toBe('gm');
    expect(todayCoworkerKey('hr')).toBe('finance');
    expect(todayCoworkerKey('meetings')).toBe('gm');
    // Every app has one of the four visible coworkers, never the hidden system one.
    for (const app of TODAY_APPS) expect(['gm', 'finance', 'sales', 'marketing']).toContain(todayCoworkerKey(app));
  });
});


describe('"Tuần này" (#3257)', () => {
  it('is shown by itself Monday to Wednesday, by the Vietnam calendar day', () => {
    // 2026-11-16 is a Monday.
    const week = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22'].map(weeklyShownByDefault);
    expect(week).toEqual([true, true, true, false, false, false, false]);
    expect(weeklyShownByDefault('not a day')).toBe(false);
  });

  it('holds the figures to its shape: decimal strings for money, null for a group that cannot be opened, nothing else', () => {
    const figures = {
      from: '2026-11-10',
      to: '2026-11-16',
      before: '2026-11-09',
      deals: null,
      money: { cash: { amount: '1.5', previous: '0' }, receivables: { amount: '0', previous: '0' }, payables: { amount: '0', previous: '0' }, flows: { in: '2500000', out: '500000' } },
      tasks: { late: 0, done: 3 },
      posts: { published: 2 },
    };
    expect(zWeeklyFigures.safeParse(figures).success).toBe(true);
    expect(zWeeklyFigures.safeParse({ ...figures, money: { ...figures.money, cash: { amount: 1.5, previous: '0' } } }).success).toBe(false);
    expect(zWeeklyFigures.safeParse({ ...figures, money: { ...figures.money, flows: { in: '-1', out: '0' } } }).success).toBe(false);
    expect(zWeeklyFigures.safeParse({ ...figures, posts: { published: -1 } }).success).toBe(false);
    expect(zWeeklyFigures.safeParse({ ...figures, title: 'x' }).success).toBe(false);
    expect(zTodayWeekly.safeParse({ figures, writtenBy: 'template', sentences: ['a'], budgetSpent: false, final: true }).success).toBe(true);
    expect(zTaskDoneCount.safeParse({ count: 3 }).success).toBe(true);
    expect(zTaskDoneCount.safeParse({ count: -1 }).success).toBe(false);
    expect(zFinanceCashFlows.safeParse({ legalEntityId: '0192f0aa-1111-7222-8333-944445555666', from: '2026-11-10', to: '2026-11-16', empty: false, cashIn: '100', cashOut: '50' }).success).toBe(true);
    expect(zFinanceCashFlows.safeParse({ legalEntityId: '0192f0aa-1111-7222-8333-944445555666', from: '2026-11-10', to: '2026-11-16', empty: false, cashIn: '-1', cashOut: '50' }).success).toBe(false);
    expect(zSocialPublishedCount.safeParse({ count: 2 }).success).toBe(true);
    expect(zSocialPublishedCount.safeParse({ count: 1.5 }).success).toBe(false);
  });
});

describe('todayCount (#3591)', () => {
  // What finance.today answers for seven pending invoices of two vendors, each with a warning: the two groups, and the flag over the same seven.
  const seven = [
    zTodayItem.parse(item({ id: 'proposals:a', count: 4 })),
    zTodayItem.parse(item({ id: 'proposals:b', count: 3 })),
    zTodayItem.parse(item({ id: 'checks-warn:e', kind: 'flag', severity: 'warn', count: 7, annotates: 'proposal', href: '/inbox' })),
  ];

  it('counts seven things for seven invoices, with or without the flag that annotates them', () => {
    expect(todayCount(seven)).toBe(7);
    expect(todayCount(seven.filter((i) => !isTodayAnnotation(i)))).toBe(7);
    expect(todayCount([])).toBe(0);
  });

  it('counts an item as what it groups, one when it has no count, and every other flag as its own', () => {
    expect(todayCount([zTodayItem.parse(item({ id: 'a' })), zTodayItem.parse(item({ id: 'b', count: 4 })), zTodayItem.parse(item({ id: 'f', kind: 'flag', severity: 'warn', count: 2 }))])).toBe(7);
  });

  it('lets only a flag annotate', () => {
    expect(zTodayItem.safeParse(item({ kind: 'flag', annotates: 'proposal', severity: 'warn' })).success).toBe(true);
    expect(zTodayItem.safeParse(item({ kind: 'message', annotates: 'proposal' })).success).toBe(false);
    expect(zTodayItem.safeParse(item({ kind: 'flag', annotates: 'invoice' })).success).toBe(false);
  });
});
