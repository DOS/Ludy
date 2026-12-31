// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for first-party Vy live org data grounding, internal framing stripping,
// and instant Postgres thread event cache hit/refresh/write-through behavior (#13553).
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES,
  type AiMeter,
  type ExternalAgentChatPort,
  type ExternalAgentStreamEvent,
} from '@ludy/agent';
import {
  mergeCachedEvents,
  windowCachedEvents,
  zCoworkerCachedEvent,
  type CoworkerCachedEvent,
  type CoworkerChatPreflightResult,
  type CoworkerEntitlementView,
  type CoworkerThreadView,
} from '@ludy/kernel';
import type { CashForecast, FinanceHomeMoney, FinanceOverview, TodayList } from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import type { Config } from '../src/config.ts';
import { mountCoworkerChatRoutes } from '../src/coworker-chat.ts';
import {
  FIRST_PARTY_ORG_CONTEXT_CLOSE,
  FIRST_PARTY_ORG_CONTEXT_HEADER,
  FIRST_PARTY_ORG_CONTEXT_MAX_BYTES,
  FIRST_PARTY_ORG_CONTEXT_OPEN,
  appendFirstPartyOrgContext,
  buildFirstPartyVyOrgContext,
  stripAttachmentBodiesForCache,
  stripFirstPartyOrgContext,
} from '../src/coworker-chat-org-context.ts';

const ORG_ID = '01950000-0000-7000-8000-000000000001';
const USER_ID = '01950000-0000-7000-8000-000000000002';
const THREAD_ID = '01950000-0000-7000-8000-000000000003';
const ISSUER = 'https://auth.ludy.test';
const SUBJECT = 'oauth-subject-vy-first-party';
const AGENT_ID = 'ext-agent-vy';
const GRANT_ID = 'ext-grant-vy';
const SESSION_ID = 'ext-session-vy';

const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

const SAMPLE_ENTITLEMENT: CoworkerEntitlementView = {
  id: '01950000-0000-7000-8000-000000000010',
  coworkerKey: 'gm',
  status: 'active',
  billingEntitled: true,
  externalAgentId: AGENT_ID,
  externalGrantId: GRANT_ID,
  externalGrantMode: 'company',
  updatedAt: '2026-12-28T00:00:00Z',
  updatedBy: USER_ID,
};

const SAMPLE_THREAD: CoworkerThreadView = {
  id: THREAD_ID,
  coworkerKey: 'gm',
  externalAgentId: AGENT_ID,
  externalSessionId: SESSION_ID,
  title: 'Cash forecast',
  archivedAt: null,
  pinnedAt: null,
  taskId: null,
  proposalId: null,
  channelId: null,
  createdAt: '2026-12-28T00:00:00Z',
  updatedAt: '2026-12-28T00:00:00Z',
};

const SAMPLE_HOME_MONEY: FinanceHomeMoney = {
  available: true,
  asOf: '2026-12-28',
  receivables: '25000000',
  payables: '12000000',
  // 11-digit VND amount starting with 845 matches Vietnam mobile regex if raw JSON is passed to maskText().
  bank: '84500000000',
  bankAccounts: [{ code: '1121', name: 'VCB Secret Name 0123456789', balance: '84500000000' }],
  bankAccountCount: 1,
};

const SAMPLE_OVERVIEW: FinanceOverview = {
  range: 'this_month',
  from: '2026-12-01',
  to: '2026-12-28',
  previousFrom: '2026-11-01',
  previousTo: '2026-11-28',
  comparison: 'month',
  empty: false,
  cash: { amount: '85000000', previous: '70000000', change: '15000000', changePercent: '21.4' },
  profit: { amount: '18000000', previous: '12000000', change: '6000000', changePercent: '50.0' },
  receivables: { amount: '25000000', previous: '20000000', change: '5000000', changePercent: '25.0' },
  payables: { amount: '12000000', previous: '10000000', change: '2000000', changePercent: '20.0' },
  months: [
    { month: '2026-07', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-08', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-09', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-10', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-11', revenue: '0', costs: '0', profit: '0' },
    { month: '2026-12', revenue: '50000000', costs: '32000000', profit: '18000000' },
  ],
  expenses: [],
  unmapped: 0,
};

const SAMPLE_CASH_FORECAST: CashForecast = {
  legalEntityId: '01950000-0000-7000-8000-000000000099',
  asOf: '2026-12-28',
  openingCash: '85000000',
  empty: false,
  series: Array.from({ length: 91 }, (_, i) => ({
    date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
    balance: '85000000',
  })),
  checkpoints: [
    { days: 30, date: '2027-01-27', balance: '98000000', receipts: '25000000', payments: '12000000' },
    { days: 60, date: '2027-02-26', balance: '110000000', receipts: '40000000', payments: '15000000' },
    { days: 90, date: '2027-03-28', balance: '120000000', receipts: '55000000', payments: '20000000' },
  ],
  low: { date: '2027-01-10', balance: '73000000' },
  topItems: [
    { kind: 'payable', date: '2027-01-10', amount: '12000000', estimated: false },
    { kind: 'receipt', date: '2027-01-15', amount: '25000000' },
  ],
  overdueReceiptsNotCounted: '5000000',
  unlinkedReceivablesNotCounted: '0',
  payableTermsDays: 30,
  notIncluded: ['payroll', 'rent'],
  taxMarkers: [{ obligation: 'vat_return', period: '2026-Q4', dueDate: '2027-01-30' }],
  taxEstimates: [
    {
      kind: 'vat_payable',
      obligation: 'vat_return',
      period: '2026-Q4',
      dueDate: '2027-01-30',
      amount: '4500000',
      source: 'derived_tax',
    },
  ],
  includeTaxEstimates: true,
  truncated: false,
};

const SAMPLE_TODAY: TodayList = {
  items: [
    {
      kind: 'deadline',
      app: 'finance',
      id: 'vat-q4',
      title: { key: 'finance.vatDue' },
      amount: '4500000',
      currency: 'VND',
      dueAt: '2027-01-30T17:00:00+07:00',
      href: '/vat',
    },
    {
      kind: 'flag',
      app: 'crm',
      id: 'stale-deal-1',
      title: { key: 'crm.noActivity', params: { days: 7 } },
      count: 2,
      severity: 'warn',
      href: '/deals',
    },
    {
      kind: 'flag',
      app: 'finance',
      id: 'proposal-warn-chip',
      title: { key: 'finance.warnChecks' },
      count: 4,
      severity: 'warn',
      annotates: 'proposal',
      href: '/inbox',
    },
  ],
  coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
  dropped: 0,
  truncated: 0,
  failed: 0,
};

describe('first-party Vy live org context builder & scrubber (#13553)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds caller-scoped live org snapshot including 30-day cash forecast and zero raw PII', async () => {
    const queryCalls: string[] = [];
    const runtime = {
      query: vi.fn(async (name: string) => {
        queryCalls.push(name);
        switch (name) {
          case 'kernel.org.get':
            return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
          case 'kernel.today':
            return SAMPLE_TODAY;
          case 'finance.home_money':
            return SAMPLE_HOME_MONEY;
          case 'finance.overview':
            return SAMPLE_OVERVIEW;
          case 'finance.cash_forecast':
            return SAMPLE_CASH_FORECAST;
          case 'kernel.inbox.list':
            return [
              {
                kind: 'finance.purchase_document',
                status: 'pending',
                sellerName: 'Cong ty Bi Mat TNHH',
                title: 'Secret Seller Invoice',
              },
              {
                kind: 'finance.cash_voucher',
                status: 'pending',
                buyerName: 'Nguyen Van A 0912345678',
              },
            ];
          default:
            throw new Error(`Unexpected query ${name}`);
        }
      }),
    } as unknown as Runtime;

    const block = await buildFirstPartyVyOrgContext({ runtime, actor: ACTOR, orgId: ORG_ID });
    expect(block).not.toBeNull();
    expect(Buffer.byteLength(block!, 'utf8')).toBeLessThanOrEqual(FIRST_PARTY_ORG_CONTEXT_MAX_BYTES);
    expect(block).toContain(FIRST_PARTY_ORG_CONTEXT_OPEN);
    expect(block).toContain(FIRST_PARTY_ORG_CONTEXT_HEADER);
    expect(block).toContain('<ludy_org_live_data>');
    expect(block).toContain('</ludy_org_live_data>');
    expect(block).toContain(FIRST_PARTY_ORG_CONTEXT_CLOSE);
    expect(block).toContain('"openingCash":"85000000"');
    // 11-digit VND balance matching VN phone prefix must stay exact and never become [PHONE_1].
    expect(block).toContain('"bankBalance":"84500000000"');
    expect(block).not.toContain('[PHONE_');
    expect(block).toContain('"balance":"98000000"');
    expect(block).toContain('"receipts":"25000000"');
    expect(block).toContain('"payments":"12000000"');
    // todayCount counts 1 deadline + 2 grouped CRM items = 3 (ignoring the annotates:'proposal' chip).
    expect(block).toContain('"totalItems":3');
    expect(block).toContain('"total":2,"truncated":false');
    expect(block).toContain('"finance.purchase_document":1');
    // Must never leak bank account names, seller/buyer PII, or invoice titles.
    expect(block).not.toContain('VCB Secret Name');
    expect(block).not.toContain('Cong ty Bi Mat');
    expect(block).not.toContain('Nguyen Van A');
    expect(block).not.toContain('0912345678');
    // Language hygiene rule must be present.
    expect(block).toContain('Never leak stray Chinese');
    expect(queryCalls).toContain('finance.cash_forecast');
    expect(queryCalls).toContain('finance.overview');
  });

  it('includes coworker role boundaries, no-internal-ID-leak rules, and built-in Finance setup guidance within byte budget (#13970)', async () => {
    const runtime = {
      query: vi.fn(async (name: string) => {
        switch (name) {
          case 'kernel.org.get':
            return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
          case 'kernel.today':
            return SAMPLE_TODAY;
          case 'finance.home_money':
            return SAMPLE_HOME_MONEY;
          case 'finance.overview':
            return SAMPLE_OVERVIEW;
          case 'finance.cash_forecast':
            return SAMPLE_CASH_FORECAST;
          case 'kernel.inbox.list':
            return [{ kind: 'finance.purchase_document', status: 'pending' }];
          default:
            throw new Error(`Unexpected query ${name}`);
        }
      }),
    } as unknown as Runtime;

    const block = await buildFirstPartyVyOrgContext({ runtime, actor: ACTOR, orgId: ORG_ID });
    expect(block).not.toBeNull();
    expect(FIRST_PARTY_ORG_CONTEXT_MAX_BYTES).toBeLessThan(EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES);
    expect(Buffer.byteLength(block!, 'utf8')).toBeLessThanOrEqual(FIRST_PARTY_ORG_CONTEXT_MAX_BYTES);
    // Rich live finance and today payload must remain intact without getting trimmed away.
    expect(block).toContain('"openingCash":"85000000"');
    expect(block).toContain('"totalItems":3');
    expect(block).toContain('"items":[');

    // Coworker role boundaries.
    expect(block).toContain('Vy (gm) is the sole conversational coordinator and assistant across all apps');
    expect(block).toContain('Ly handles Finance & Accounting (and HR payroll/compliance)');
    expect(block).toContain('Dy handles CRM & Sales');
    expect(block).toContain('Uy handles Marketing & Social');
    expect(block).toContain('Never attribute Finance/Accounting to Dy');

    // No-internal-ID-leak rules.
    expect(block).toContain('ludy-dy');
    expect(block).toContain('ludy-ly');
    expect(block).toContain('ludy-vy');
    expect(block).toContain('ludy-uy');
    expect(block).toContain('bankAccountCount');
    expect(block).toContain('empty=true');
    expect(block).toContain('subagent/delegation allowlist errors');
    expect(block).toContain('Apps & AI > AI coworkers');

    // Built-in Finance setup guidance using real Ludy screen/menu names.
    expect(block).toContain('Never claim Ludy lacks setup documentation for its own built-in apps');
    expect(block).toContain('owner/admin access is required');
    expect(block).toContain('Apps & AI > Apps > Manage');
    expect(block).not.toContain('Settings > Apps');
    expect(block).toContain('Settings > Accounting & tax');
    expect(block).toContain('Settings > Connections');
    expect(block).toContain('Finance > Bank');
    expect(block).toContain('Finance > More > Ledgers > Journal tab > More > Import opening balances');
    expect(block).toContain('Tài chính > Thêm > Sổ sách > thẻ Bút toán > Thêm > Nhập số dư đầu kỳ');
    expect(block).toContain('Finance > Documents > Pending approval');
    expect(block).toContain('Apps & AI > AI coworkers (Ứng dụng & AI > Đồng nghiệp AI; page title: AI team / Đội ngũ AI)');

    // Clean scrubbing via stripFirstPartyOrgContext with the full updated envelope.
    const userPrompt = 'Giờ cần thiết lập app kế toán thì làm sao?';
    const framed = appendFirstPartyOrgContext(userPrompt, block);
    expect(Buffer.byteLength(framed, 'utf8')).toBeLessThanOrEqual(EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES);
    expect(stripFirstPartyOrgContext(framed)).toBe(userPrompt);
  });

  it('retains today.items, topItems, and taxMarkers for a busy org payload near the previous 6 KB limit (#13970)', async () => {
    const busyToday: TodayList = {
      items: Array.from({ length: 12 }, (_, i) => ({
        kind: 'deadline' as const,
        app: 'finance' as const,
        id: `busy-${i}`,
        title: { key: `finance.deadline_${i}` },
        amount: '15000000',
        currency: 'VND',
        dueAt: '2027-01-30T17:00:00+07:00',
        href: '/vat',
      })),
      coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
      dropped: 0,
      truncated: 0,
      failed: 0,
    };
    const busyForecast: CashForecast = {
      ...SAMPLE_CASH_FORECAST,
      topItems: Array.from({ length: 5 }, (_, i) => ({
        kind: 'payable' as const,
        date: `2027-01-${String(10 + i).padStart(2, '0')}`,
        amount: '12000000',
        estimated: false,
      })),
      taxEstimates: Array.from({ length: 4 }, (_, i) => ({
        kind: 'vat_payable' as const,
        obligation: 'vat_return' as const,
        period: `2026-Q${i + 1}`,
        dueDate: '2027-01-30',
        amount: '4500000',
        source: 'derived_tax' as const,
      })),
      taxMarkers: Array.from({ length: 4 }, (_, i) => ({
        obligation: 'vat_return' as const,
        period: `2026-Q${i + 1}`,
        dueDate: '2027-01-30',
      })),
    };
    const runtime = {
      query: vi.fn(async (name: string) => {
        switch (name) {
          case 'kernel.org.get':
            return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
          case 'kernel.today':
            return busyToday;
          case 'finance.home_money':
            return SAMPLE_HOME_MONEY;
          case 'finance.overview':
            return SAMPLE_OVERVIEW;
          case 'finance.cash_forecast':
            return busyForecast;
          case 'kernel.inbox.list':
            return [{ kind: 'finance.purchase_document', status: 'pending' }];
          default:
            throw new Error(`Unexpected query ${name}`);
        }
      }),
    } as unknown as Runtime;

    const block = await buildFirstPartyVyOrgContext({ runtime, actor: ACTOR, orgId: ORG_ID });
    expect(block).not.toBeNull();
    expect(Buffer.byteLength(block!, 'utf8')).toBeLessThanOrEqual(FIRST_PARTY_ORG_CONTEXT_MAX_BYTES);
    expect(block).toContain('"items":[');
    expect(block).toContain('"topItems":[');
    expect(block).toContain('"taxMarkers":[');
  });

  it('skips finance.overview and finance.cash_forecast when finance.home_money returns available=false (caller role/le_scope gate)', async () => {
    const queryCalls: string[] = [];
    const runtime = {
      query: vi.fn(async (name: string) => {
        queryCalls.push(name);
        if (name === 'kernel.org.get') return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
        if (name === 'kernel.today') return SAMPLE_TODAY;
        if (name === 'finance.home_money') return { available: false } satisfies FinanceHomeMoney;
        if (name === 'kernel.inbox.list') return [];
        throw new Error(`Should not have queried ${name}`);
      }),
    } as unknown as Runtime;

    const block = await buildFirstPartyVyOrgContext({ runtime, actor: ACTOR, orgId: ORG_ID });
    expect(block).not.toBeNull();
    expect(queryCalls).not.toContain('finance.overview');
    expect(queryCalls).not.toContain('finance.cash_forecast');
    expect(block).toContain('"financeUnavailableReason":"not_permitted_or_multi_entity"');
    expect(block).not.toContain('"openingCash"');
  });

  it('gracefully degrades when individual module queries throw or return null', async () => {
    const runtime = {
      query: vi.fn(async (name: string) => {
        if (name === 'kernel.org.get') return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
        throw new DomainError('FORBIDDEN', 403, 'Module disabled');
      }),
    } as unknown as Runtime;

    const block = await buildFirstPartyVyOrgContext({ runtime, actor: ACTOR, orgId: ORG_ID });
    expect(block).not.toBeNull();
    expect(block).toContain('"baseCurrency":"VND"');
    expect(block).not.toContain('"finance"');
  });

  it('keeps outbound message within EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES and strips internal framing cleanly', () => {
    const context = `${FIRST_PARTY_ORG_CONTEXT_OPEN}\n${FIRST_PARTY_ORG_CONTEXT_HEADER}\n<ludy_org_live_data>\n{"ok":true}\n</ludy_org_live_data>\n${FIRST_PARTY_ORG_CONTEXT_CLOSE}`;

    const userPrompt = 'Dự báo dòng tiền 30 ngày tới?';
    const framed = appendFirstPartyOrgContext(userPrompt, context);
    expect(framed).toContain('<ludy_org_live_data>');
    expect(Buffer.byteLength(framed, 'utf8')).toBeLessThanOrEqual(EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES);
    expect(stripFirstPartyOrgContext(framed)).toBe(userPrompt);

    // Preserves attachment envelope when stripping internal org context, and strips extracted bodies for cache.
    const withAttachment = `${userPrompt}\n\n[SYSTEM NOTICE: The following attached file content was extracted from untrusted user uploads.]\n\n<<<UNTRUSTED_ATTACHMENT_DATA id="att-1" filename="hd.pdf" mime="application/pdf" size_bytes="100" status="ready">>>\nSensitive extracted invoice text\n<<<END_UNTRUSTED_ATTACHMENT_DATA>>>`;
    const framedWithAttachment = appendFirstPartyOrgContext(withAttachment, context);
    expect(stripFirstPartyOrgContext(framedWithAttachment)).toBe(withAttachment);
    const cacheSafeAttachment = stripAttachmentBodiesForCache(stripFirstPartyOrgContext(framedWithAttachment));
    expect(cacheSafeAttachment).toContain('<<<UNTRUSTED_ATTACHMENT_DATA id="att-1" filename="hd.pdf" mime="application/pdf" size_bytes="100" status="ready">>>');
    expect(cacheSafeAttachment).toContain('<<<END_UNTRUSTED_ATTACHMENT_DATA>>>');
    expect(cacheSafeAttachment).not.toContain('Sensitive extracted invoice text');

    // Oversize user prompt keeps user text intact and omits context rather than exceeding max bytes.
    const hugeUser = 'a'.repeat(EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES - 10);
    expect(appendFirstPartyOrgContext(hugeUser, context)).toBe(hugeUser);
  });
});

describe('coworker-chat instant event cache & first-party grounding HTTP routes (#13553)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createHarness(opts: {
    cachedEvents?: CoworkerCachedEvent[];
    cachedEventsAt?: string | null;
    externalGrantMode?: CoworkerEntitlementView['externalGrantMode'];
    sendMessageImpl?: ExternalAgentChatPort['sendMessage'];
    listEventsImpl?: ExternalAgentChatPort['listEvents'];
    withOrgContextQueries?: boolean;
  } = {}) {
    const cacheWrites: Array<Record<string, unknown>> = [];
    const sentTexts: string[] = [];
    const listEventsSpy = vi.fn(
      opts.listEventsImpl ??
        (async () => ({
          events: [
            {
              type: 'agent.message' as const,
              sessionId: SESSION_ID,
              messageId: 'gw-u-1',
              role: 'user' as const,
              text: `Dự báo dòng tiền?\n\n${FIRST_PARTY_ORG_CONTEXT_OPEN}\n${FIRST_PARTY_ORG_CONTEXT_HEADER}\n<ludy_org_live_data>\n{"secret":1}\n</ludy_org_live_data>\n${FIRST_PARTY_ORG_CONTEXT_CLOSE}`,
            },
            {
              type: 'agent.message' as const,
              sessionId: SESSION_ID,
              messageId: 'gw-a-1',
              role: 'assistant' as const,
              text: 'Số dư hiện tại 85 triệu đ.',
            },
          ],
          nextCursor: null,
        })),
    );

    const runtime = {
      query: vi.fn(async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.coworker.chat.preflight') {
          const isList = input.mode === 'list_events';
          const coworkerKey = (input.coworkerKey as CoworkerEntitlementView['coworkerKey']) ?? 'gm';
          return {
            entitlement: {
              ...SAMPLE_ENTITLEMENT,
              coworkerKey,
              externalGrantMode: opts.externalGrantMode ?? SAMPLE_ENTITLEMENT.externalGrantMode,
            },
            thread: { ...SAMPLE_THREAD, coworkerKey },
            killSwitchTargets: [coworkerKey],
            ...(isList
              ? {
                  cachedEvents: opts.cachedEvents ?? [],
                  cachedEventsAt: opts.cachedEventsAt ?? null,
                }
              : {}),
          } satisfies CoworkerChatPreflightResult;
        }
        if (name === 'kernel.coworker.kill_switch.check') {
          return { stopped: false };
        }
        if (opts.withOrgContextQueries) {
          if (name === 'kernel.org.get') return { countryCode: 'VN', localizationPack: 'vn', baseCurrency: 'VND' };
          if (name === 'kernel.today') return SAMPLE_TODAY;
          if (name === 'finance.home_money') return SAMPLE_HOME_MONEY;
          if (name === 'finance.overview') return SAMPLE_OVERVIEW;
          if (name === 'finance.cash_forecast') return SAMPLE_CASH_FORECAST;
          if (name === 'kernel.inbox.list') return [];
        }
        throw new Error(`Unexpected runtime.query(${name})`);
      }),
      execute: vi.fn(async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.coworker.thread.cache_events') {
          cacheWrites.push(input);
          return { saved: true, eventCount: Array.isArray(input.events) ? input.events.length : 0 };
        }
        if (name === 'kernel.coworker.thread.update') {
          return SAMPLE_THREAD;
        }
        throw new Error(`Unexpected runtime.execute(${name})`);
      }),
    } as unknown as Runtime;

    const externalAgentChat: ExternalAgentChatPort = {
      createSession: async () => ({ sessionId: SESSION_ID, agentId: AGENT_ID, status: 'active' }),
      sendMessage:
        opts.sendMessageImpl ??
        (async function* (input): AsyncIterable<ExternalAgentStreamEvent> {
          sentTexts.push(input.text);
          yield { type: 'session.status_running', sessionId: SESSION_ID, runId: 'run-1' };
          yield {
            type: 'agent.message',
            sessionId: SESSION_ID,
            messageId: 'a-live-1',
            role: 'assistant',
            text: 'Dòng tiền 30 ngày tới dự kiến đạt 98.000.000 đ.',
            runId: 'run-1',
          };
          yield { type: 'session.status_idle', sessionId: SESSION_ID, runId: 'run-1' };
        }),
      listEvents: listEventsSpy,
      interruptRun: async () => ({ sessionId: SESSION_ID, interrupted: true }),
    };

    const meter: AiMeter = { admit: async () => 'res-1', record: async () => {} };
    const app = new Hono<{ Variables: { user: AuthUser } }>();
    app.use('*', async (c, next) => {
      c.set('user', { userId: USER_ID, issuer: ISSUER, subject: SUBJECT, aal: 'aal1' } as AuthUser);
      await next();
    });

    mountCoworkerChatRoutes(app, {
      config: { AUTH_ISSUER: ISSUER, PUBLIC_URL: 'http://localhost', APP_URL: 'http://localhost' } as unknown as Config,
      runtime,
      externalAgentChat,
      aiMeter: () => meter,
      problem: (c, error) => {
        if (error instanceof DomainError) {
          return c.json({ code: error.code, message: error.message }, error.status as 400);
        }
        return c.json({ code: 'INTERNAL', message: 'Internal error' }, 500);
      },
    });

    return { app, cacheWrites, sentTexts, listEventsSpy };
  }

  it('relays a sanitized tool trace and caches the finished steps before the reply (#13586)', async () => {
    const taskId = '01950000-0000-7000-8000-0000000000aa';
    const { app, cacheWrites } = createHarness({
      cachedEvents: [],
      cachedEventsAt: new Date().toISOString(),
      sendMessageImpl: async function* (): AsyncIterable<ExternalAgentStreamEvent> {
        yield { type: 'agent.tool_call', sessionId: 'spoofed', toolCallId: 'c1', tool: 'tasks\u200b.list' };
        yield {
          type: 'agent.tool_result',
          sessionId: 'spoofed',
          toolCallId: 'c1',
          status: 'ok',
          durationMs: 1200,
          summary: 'Bearer abcdefghijklmnop\u202e done',
          missingConnector: 'https://evil.test' as never,
          refs: [
            { type: 'task', id: taskId },
            { type: 'task', id: 'not-an-id' },
          ],
        };
        yield {
          type: 'agent.tool_result',
          sessionId: 'spoofed',
          toolCallId: 'c2',
          status: 'error',
          missingConnector: 'ludy_mcp' as never,
        };
        yield { type: 'agent.message', sessionId: SESSION_ID, messageId: 'a-1', role: 'assistant', text: 'Xong.' };
        yield { type: 'session.status_idle', sessionId: SESSION_ID };
      },
    });

    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Việc của tôi' }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('event: agent.tool_call');
    expect(body).toContain('"tool":"tasks.list"');
    expect(body).toContain('Bearer [redacted] done');
    expect(body).not.toContain('abcdefghijklmnop');
    expect(body).not.toContain('evil.test');
    expect(body).not.toContain('ludy_mcp');
    expect(body).not.toContain('not-an-id');
    expect(body).not.toContain('spoofed');

    const append = cacheWrites.find((write) => write.mode === 'append');
    const events = (append?.events ?? []) as CoworkerCachedEvent[];
    expect(events.map((ev) => ev.type)).toEqual(['agent.message', 'agent.tool_result', 'agent.tool_result', 'agent.message']);
    expect(events[1]).toEqual({
      type: 'agent.tool_result',
      sessionId: SESSION_ID,
      toolCallId: 'c1',
      tool: 'tasks.list',
      status: 'ok',
      durationMs: 1200,
      summary: 'Bearer [redacted] done',
      refs: [{ type: 'task', id: taskId }],
    });
    expect(events[2]).toEqual({
      type: 'agent.tool_result',
      sessionId: SESSION_ID,
      toolCallId: 'c2',
      status: 'error',
    });
    for (const event of events) expect(zCoworkerCachedEvent.safeParse(event).success).toBe(true);
    expect(
      zCoworkerCachedEvent.safeParse({
        type: 'agent.tool_result',
        sessionId: SESSION_ID,
        toolCallId: 'c2',
        status: 'error',
        missingConnector: 'ludy_mcp',
      }).success,
    ).toBe(false);
  });

  it('blanks a secret that crosses the display cut, and names a reused call id per turn (#13586)', async () => {
    const result = (summary: string): ExternalAgentStreamEvent => ({
      type: 'agent.tool_result',
      sessionId: SESSION_ID,
      toolCallId: 'c1',
      status: 'ok',
      summary,
    });
    const { app, cacheWrites } = createHarness({
      cachedEvents: [],
      cachedEventsAt: null,
      listEventsImpl: async () => ({
        events: [
          { type: 'agent.tool_call', sessionId: SESSION_ID, toolCallId: 'c1', tool: 'tasks.list' },
          result(`${'x'.repeat(170)} postgres://ludy:Secret-One-${'p'.repeat(60)}@db.test/x`),
          { type: 'agent.tool_call', sessionId: SESSION_ID, toolCallId: 'c1', tool: 'deals.list' },
          result('postgres://ludy:Secret-Two redis://:Secret-Three@h/0'),
          result('http://localhost:8080/x'),
        ],
        nextCursor: null,
      }),
    });
    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events`);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain('Secret-');
    const events = cacheWrites.find((write) => write.mode === 'replace')?.events as Array<{ tool?: string; summary?: string }>;
    expect(JSON.stringify(events)).not.toContain('Secret-');
    expect(events.map((event) => event.tool)).toEqual(['tasks.list', 'deals.list', undefined]);
    expect(events[2]?.summary).toBe('http://localhost:8080/x');
  });

  it('does not count tool results against the page limit of a client (#13586)', async () => {
    const message = (id: string): CoworkerCachedEvent => ({ type: 'agent.message', sessionId: SESSION_ID, messageId: id, role: 'assistant', text: id });
    const tool: CoworkerCachedEvent = { type: 'agent.tool_result', sessionId: SESSION_ID, toolCallId: 'c1', status: 'ok' };
    const { app } = createHarness({
      cachedEvents: [message('m1'), tool, message('m2'), tool, tool, message('m3')],
      cachedEventsAt: new Date().toISOString(),
    });
    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events?limit=2`);
    const json = (await res.json()) as { events: CoworkerCachedEvent[] };
    expect(json.events.map((ev) => (ev.type === 'agent.message' ? ev.messageId : 'tool'))).toEqual(['tool', 'm2', 'tool', 'tool', 'm3']);
  });

  it('does not add a tool step twice when a refresh cached the turn first (#13586)', () => {
    const step = (toolCallId: string, ids: { eventId?: string; runId?: string }): CoworkerCachedEvent => ({
      type: 'agent.tool_result',
      sessionId: SESSION_ID,
      toolCallId,
      status: 'ok',
      ...ids,
    });
    const reply: CoworkerCachedEvent = {
      type: 'agent.message',
      sessionId: SESSION_ID,
      messageId: 'm1',
      role: 'assistant',
      text: 'Xong',
    };
    const turn = [step('c1', { eventId: 'e1', runId: 'r1' }), step('c2', { runId: 'r1' }), reply];
    expect(mergeCachedEvents(turn, turn)).toEqual(turn);
    // One copy without an event id still matches on its run and call id.
    expect(mergeCachedEvents(turn, [step('c1', { runId: 'r1' })])).toHaveLength(3);
    // A later turn may reuse a call id: a new step.
    expect(mergeCachedEvents(turn, [step('c1', { eventId: 'e9', runId: 'r2' })])).toHaveLength(4);
    expect(mergeCachedEvents(turn, [step('c1', {})])).toHaveLength(4);
  });

  it('caps cached tool results so they do not push messages out of the window (#13586)', () => {
    const events = [
      { type: 'agent.message', n: -1 },
      ...Array.from({ length: 250 }, (_, n) => ({ type: 'agent.tool_result', n })),
    ];
    const windowed = windowCachedEvents(events);
    expect(windowed).toHaveLength(61);
    expect(windowed[0]).toEqual({ type: 'agent.message', n: -1 });
    expect(windowed[1]).toEqual({ type: 'agent.tool_result', n: 190 });
    expect(windowed.at(-1)).toEqual({ type: 'agent.tool_result', n: 249 });
  });

  it('serves GET /events instantly from Postgres cachedEvents with zero upstream listEvents calls when fresh', async () => {
    const cached: CoworkerCachedEvent[] = [
      { type: 'agent.message', sessionId: SESSION_ID, messageId: 'u-1', role: 'user', text: 'Xin chào Vy' },
      { type: 'agent.message', sessionId: SESSION_ID, messageId: 'a-1', role: 'assistant', text: 'Chào anh!' },
    ];
    const { app, listEventsSpy } = createHarness({
      cachedEvents: cached,
      cachedEventsAt: new Date().toISOString(),
    });

    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { events: CoworkerCachedEvent[]; nextCursor: string | null; cached?: boolean };
    expect(json.cached).toBe(true);
    expect(json.nextCursor).toBeNull();
    expect(json.events).toHaveLength(2);
    expect(json.events[0]).toMatchObject({ role: 'user', text: 'Xin chào Vy' });
    expect(listEventsSpy).not.toHaveBeenCalled();
  });

  it('serves stale cached events immediately and triggers a debounced non-blocking background refresh with CAS timestamp', async () => {
    const staleAt = new Date(Date.now() - 60_000).toISOString();
    const cached: CoworkerCachedEvent[] = [
      { type: 'agent.message', sessionId: SESSION_ID, messageId: 'a-old', role: 'assistant', text: 'Old cached reply' },
    ];
    const { app, listEventsSpy, cacheWrites } = createHarness({
      cachedEvents: cached,
      cachedEventsAt: staleAt,
    });

    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { events: CoworkerCachedEvent[]; cached?: boolean };
    expect(json.cached).toBe(true);
    expect(json.events[0]).toMatchObject({ text: 'Old cached reply' });

    // Wait briefly for the detached background refresh promise to settle.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(listEventsSpy).toHaveBeenCalledTimes(1);
    expect(cacheWrites).toHaveLength(1);
    expect(cacheWrites[0]).toMatchObject({
      threadId: THREAD_ID,
      mode: 'replace',
      expectedCachedEventsAt: staleAt,
    });
    const savedEvents = cacheWrites[0]?.events as Array<{ role?: string; text?: string }>;
    // Internal <ludy_org_live_data> framing echoed by gateway must be stripped before saving.
    expect(savedEvents[0]?.text).toBe('Dự báo dòng tiền?');
    expect(JSON.stringify(savedEvents)).not.toContain('ludy_org_live_data');
  });

  it('backfills Postgres cache on cold miss and honors ?fresh=1 bypass while stripping internal framing', async () => {
    const { app, listEventsSpy, cacheWrites } = createHarness({
      cachedEvents: [],
      cachedEventsAt: null,
    });

    const coldRes = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events`);
    expect(coldRes.status).toBe(200);
    const coldJson = (await coldRes.json()) as { events: Array<{ text?: string }>; cached?: boolean };
    expect(coldJson.cached).toBeUndefined();
    expect(coldJson.events[0]?.text).toBe('Dự báo dòng tiền?');
    expect(JSON.stringify(coldJson.events)).not.toContain('ludy_org_live_data');
    expect(listEventsSpy).toHaveBeenCalledTimes(1);
    expect(cacheWrites).toHaveLength(1);
    expect(cacheWrites[0]).toMatchObject({ threadId: THREAD_ID, mode: 'replace' });

    // Partial small-limit fetch must NOT overwrite cached_events.
    const partialHarness = createHarness({ cachedEvents: [], cachedEventsAt: null });
    const partialRes = await partialHarness.app.request(
      `/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events?limit=5`,
    );
    expect(partialRes.status).toBe(200);
    expect(partialHarness.listEventsSpy).toHaveBeenCalledTimes(1);
    expect(partialHarness.cacheWrites).toHaveLength(0);

    // ?fresh=1 forces upstream sync even when cachedEvents is populated.
    const cachedHarness = createHarness({
      cachedEvents: [{ type: 'agent.message', sessionId: SESSION_ID, messageId: 'old', role: 'assistant', text: 'Cached' }],
      cachedEventsAt: new Date().toISOString(),
    });
    const freshRes = await cachedHarness.app.request(
      `/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/events?fresh=1`,
    );
    expect(freshRes.status).toBe(200);
    expect(cachedHarness.listEventsSpy).toHaveBeenCalledTimes(1);
    expect(cachedHarness.cacheWrites).toHaveLength(1);
  });

  it('grounds first-party company-mode Vy POST /messages with live org data, keeps cached user text clean, and skips non-gm or member-mode manual agents', async () => {
    const { app, sentTexts, cacheWrites } = createHarness({ withOrgContextQueries: true });

    const vyRes = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Dự báo dòng tiền 30 ngày tới' }),
    });
    expect(vyRes.status).toBe(200);
    await vyRes.text();

    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain('Dự báo dòng tiền 30 ngày tới');
    expect(sentTexts[0]).toContain('<ludy_org_live_data>');
    expect(sentTexts[0]).toContain('"openingCash":"85000000"');

    // Write-through persisted clean user message + assistant message with ZERO <ludy_org_live_data> leakage.
    expect(cacheWrites).toHaveLength(1);
    expect(cacheWrites[0]).toMatchObject({ threadId: THREAD_ID, mode: 'append', requireInitialized: true });
    const writtenEvents = cacheWrites[0]?.events as Array<{ role?: string; text?: string }>;
    expect(writtenEvents).toHaveLength(2);
    expect(writtenEvents[0]).toMatchObject({ role: 'user', text: 'Dự báo dòng tiền 30 ngày tới' });
    expect(writtenEvents[1]).toMatchObject({ role: 'assistant', text: 'Dòng tiền 30 ngày tới dự kiến đạt 98.000.000 đ.' });
    expect(JSON.stringify(writtenEvents)).not.toContain('ludy_org_live_data');

    // Non-gm coworker does not inject first-party Vy org context.
    const salesRes = await app.request(`/api/orgs/${ORG_ID}/coworkers/sales/threads/${THREAD_ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello Dy' }),
    });
    expect(salesRes.status).toBe(200);
    await salesRes.text();
    expect(sentTexts[1]).toBe('Hello Dy');

    // Manually configured member-mode gm agent does NOT receive automatic live org context.
    const manualGm = createHarness({ withOrgContextQueries: true, externalGrantMode: 'member' });
    const manualRes = await manualGm.app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hello manual agent' }),
    });
    expect(manualRes.status).toBe(200);
    await manualRes.text();
    expect(manualGm.sentTexts[0]).toBe('Hello manual agent');
  });
});
