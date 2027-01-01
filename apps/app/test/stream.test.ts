// Client side of the invalidation stream (issue #69): a hint marks stale exactly the cached queries that show that
// record (by id) or list its kind, events are parsed strictly, and the client reconnects with a fresh ticket.
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, type QueryKey } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STAGED_STATEMENTS_LIMIT, STREAM_HINT_MANY_ID, type contract } from '@ludy/kernel-contract';
import {
  clearConversationFullRefreshState,
  needsConversationFullRefresh,
} from '../src/lib/conversation-detail-incremental.ts';
import {
  ACCESS_RETRY_MS,
  RECONNECT_MIN_MS,
  HINT_MAX_WAIT_MS,
  HINT_QUIET_MS,
  createHintBatcher,
  invalidateHint,
  invalidateHints,
  parseCloseEvent,
  parseHintEvent,
  startStreamClient,
  type EventSourceLike,
} from '../src/lib/stream.ts';

const client: ContractRouterClient<typeof contract> = createORPCClient(new RPCLink({ url: 'http://localhost/api/rpc' }));
const orpc = createTanstackQueryUtils(client);

const P1 = '0190a000-0000-7000-8000-000000000001';
const P2 = '0190a000-0000-7000-8000-000000000002';
const FILE = '0190a000-0000-7000-8000-0000000000f1';
const REVISED_FILE = '0190a000-0000-7000-8000-0000000000f3';
const ENTRY = '0190a000-0000-7000-8000-0000000000e1';
const DOC = '0190a000-0000-7000-8000-0000000000d1';

const SOCIAL = '0190a000-0000-7000-8000-0000000000c1';
const DEAL = '0190a000-0000-7000-8000-0000000000b1';
const DEAL2 = '0190a000-0000-7000-8000-0000000000b2';
const CONTACT = '0190a000-0000-7000-8000-0000000000a5';
const CONTACT2 = '0190a000-0000-7000-8000-0000000000a6';

function seeded() {
  const qc = new QueryClient();
  const keys = {
    inboxPending: orpc.inbox.list.queryKey({ input: { status: 'pending' } }),
    inboxDone: orpc.inbox.list.queryKey({ input: { status: 'executed' } }),
    detail1: orpc.inbox.get.queryKey({ input: { id: P1 } }),
    detail2: orpc.inbox.get.queryKey({ input: { id: P2 } }),
    files: orpc.files.recent.queryKey(),
    marketplaceStaged: orpc.marketplace.staged.queryKey({ input: {} }),
    batch: orpc.files.batch.queryKey({ input: { ids: [FILE] } }),
    journal: orpc.journal.list.queryKey({ input: {} }),
    entry: orpc.journal.get.queryKey({ input: { id: ENTRY } }),
    documents: orpc.documents.list.queryKey({ input: {} }),
    parties: orpc.parties.list.queryKey({ input: {} }),
    vendors: orpc.parties.vendors.infiniteKey({ input: () => ({}), initialPageParam: undefined }),
    salesGaps: orpc.vat.salesNumberGaps.queryKey({ input: { period: '2026-09' } }),
    customers: orpc.parties.customers.infiniteKey({ input: () => ({}), initialPageParam: undefined }),
    ledger: orpc.ledger.period.queryKey({ input: { period: '2026-09' } }),
    ledgerAccount: orpc.ledger.account.queryKey({ input: { period: '2026-09', accountCode: '331' } }),
    ledgerStatements: orpc.ledger.statements.queryKey({ input: { period: '2026-09' } }),
    ledgerHtkkCheck: orpc.ledger.statementsHtkkCheck.queryKey({ input: { year: 2026 } }),
    overview: orpc.financeOverview.get.queryKey({ input: { range: 'last_30_days' } }),
    overviewExplain: orpc.financeOverview.explain.queryKey({ input: { range: 'last_30_days' } }),
    homeMoney: orpc.financeHomeMoney.get.queryKey({ input: {} }),
    monthClose: orpc.financeMonthClose.get.queryKey({ input: { month: '2026-10' } }),
    monthCloseExplain: orpc.financeMonthClose.explain.queryKey({ input: { month: '2026-10' } }),
    yearEnd: orpc.financeYearEnd.get.queryKey({ input: { year: 2026 } }),
    yearEndExplain: orpc.financeYearEnd.explain.queryKey({ input: { year: 2026 } }),
    me: orpc.me.get.queryKey(),
    org: orpc.org.get.queryKey(),
    socialList: orpc.social.posts.list.queryKey({ input: {} }),
    socialPost: orpc.social.posts.get.queryKey({ input: { postId: SOCIAL } }),
    socialOther: orpc.social.posts.get.queryKey({ input: { postId: '0190a000-0000-7000-8000-0000000000c2' } }),
    socialQueue: orpc.social.queues.get.queryKey({ input: { connectionId: '0190a000-0000-7000-8000-0000000000c3' } }),
    socialSlots: orpc.social.queues.openSlots.queryKey({ input: { connectionId: '0190a000-0000-7000-8000-0000000000c3', from: '2026-10-23T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z' } }),
    socialNotifications: orpc.social.notifications.list.queryKey({ input: {} }),
    dealBoard: orpc.crm.deals.board.queryKey({ input: {} }),
    dealList: orpc.crm.deals.list.infiniteKey({ input: () => ({}), initialPageParam: undefined }),
    dealGet: orpc.crm.deals.get.queryKey({ input: { dealId: DEAL } }),
    dealGetOther: orpc.crm.deals.get.queryKey({ input: { dealId: DEAL2 } }),
    dealsOfContact: orpc.crm.deals.byParty.queryKey({ input: { partyId: CONTACT } }),
    companyPeople: [...orpc.crm.contacts.key(), 'company-people', CONTACT2],
    nextSteps: orpc.crm.nextSteps.list.queryKey({ input: {} }),
    dealsOfOtherContact: orpc.crm.deals.byParty.queryKey({ input: { partyId: CONTACT2 } }),
    contactList: orpc.crm.contacts.list.infiniteKey({ input: () => ({}), initialPageParam: undefined }),
    contactSearch: orpc.crm.parties.search.queryKey({ input: { q: 'abc', limit: 5 } }),
    contactTimeline: orpc.parties.timeline.queryKey({ input: { partyId: CONTACT } }),
    otherTimeline: orpc.parties.timeline.queryKey({ input: { partyId: CONTACT2 } }),
  };
  // Partial records: invalidateHint reads only the ids, so the seeds skip the rest of each response's shape.
  const seed = (key: QueryKey, data: unknown) => qc.setQueryData(key, data);
  for (const key of Object.values(keys)) seed(key, {});
  seed(keys.detail1, { file: { id: FILE }, readFromFile: { id: REVISED_FILE }, result: { documentId: DOC, journalEntryId: ENTRY } });
  seed(keys.detail2, { file: { id: '0190a000-0000-7000-8000-0000000000f2' }, readFromFile: null, result: null });
  const stale = () =>
    Object.entries(keys)
      .filter(([, key]) => qc.getQueryState(key)?.isInvalidated)
      .map(([name]) => name)
      .sort();
  return { qc, stale };
}

describe('invalidateHint', () => {
  it('proposal: the inbox lists, the files lists and that proposal only', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'proposal', id: P1 });
    // batch: the intake list's files, whose chips follow their proposal (#2009).
    // monthClose: the month-close checklist counts the proposals that still wait.
    expect(stale()).toEqual(['batch', 'detail1', 'files', 'inboxDone', 'inboxPending', 'monthClose', 'monthCloseExplain']);
  });

  it('file and extraction: the lists and the proposal that shows the file', async () => {
    for (const type of ['file', 'extraction'] as const) {
      for (const fileId of [FILE, REVISED_FILE]) {
        const { qc, stale } = seeded();
        await invalidateHint(qc, { type, id: fileId });
        // marketplaceStaged: an order report read in the sandbox shows up as its card without a reload (#2515).
        expect(stale()).toEqual(['batch', 'detail1', 'files', 'inboxDone', 'inboxPending', 'marketplaceStaged']);
      }
    }
  });

  it('file and extraction: also invalidates paged files.staged queries (#2187)', async () => {
    for (const type of ['file', 'extraction'] as const) {
      const qc = new QueryClient();
      const paged = orpc.files.staged.queryKey({ input: { limit: STAGED_STATEMENTS_LIMIT } });
      const me = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      seed(paged, { items: [], nextCursor: null, totalCount: 0 });
      seed(me);
      await invalidateHint(qc, { type, id: FILE });
      expect(qc.getQueryState(paged)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(me)?.isInvalidated).toBe(false);
    }
  });

  it('journal_entry: the journal, that entry, the documents, the ledger reports and statements, the overview, the Home money tiles, the customers and the proposal that posted it', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'journal_entry', id: ENTRY });
    expect(stale()).toEqual(['customers', 'detail1', 'documents', 'entry', 'homeMoney', 'journal', 'ledger', 'ledgerAccount', 'ledgerHtkkCheck', 'ledgerStatements', 'monthClose', 'monthCloseExplain', 'overview', 'overviewExplain', 'yearEnd', 'yearEndExplain']);
  });

  it('document: the documents, the vendors, the customers, the sales number gaps and the proposal that recorded it', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'document', id: DOC });
    expect(stale()).toEqual(['customers', 'detail1', 'documents', 'parties', 'salesGaps', 'vendors']);
  });

  it('journal_entry and document: invalidate Wave 7 statement drilldown, working capital, supplier risk, and cross-audit queries (#11045, #11011)', async () => {
    for (const type of ['journal_entry', 'document'] as const) {
      const qc = new QueryClient();
      const drilldownKey = orpc.ledger.statementLineDrilldown.queryKey({
        input: { statement: 'b02', lineCode: '01', fromDate: '2026-09-01', toDate: '2026-09-30', limit: 50 },
      });
      const workingCapitalKey = orpc.financeWorkingCapital.workbench.queryKey({ input: { period: '2026-09' } });
      const supplierRiskKey = orpc.financeMonthEnd.supplierRisk.queryKey({ input: { month: '2026-09' } });
      const crossAuditKey = orpc.financeMonthEnd.crossAudit.queryKey({ input: { month: '2026-09' } });
      const meKey = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      for (const key of [drilldownKey, workingCapitalKey, supplierRiskKey, crossAuditKey, meKey]) {
        seed(key);
      }

      await invalidateHint(qc, { type, id: type === 'journal_entry' ? ENTRY : DOC });
      expect(qc.getQueryState(drilldownKey)?.isInvalidated, `${type} statementLineDrilldown`).toBe(true);
      expect(qc.getQueryState(workingCapitalKey)?.isInvalidated, `${type} workingCapital`).toBe(true);
      expect(qc.getQueryState(supplierRiskKey)?.isInvalidated, `${type} supplierRisk`).toBe(true);
      expect(qc.getQueryState(crossAuditKey)?.isInvalidated, `${type} crossAudit`).toBe(true);
      expect(qc.getQueryState(meKey)?.isInvalidated, `${type} me`).toBe(false);
    }
  });

  it('document, journal_entry, file, extraction, and proposal: invalidate financeMonthEnd.citEvidenceChecklist only, never citEvidenceSummary (#11095)', async () => {
    const cases: ReadonlyArray<{ type: 'document' | 'journal_entry' | 'file' | 'extraction' | 'proposal'; id: string }> = [
      { type: 'document', id: DOC },
      { type: 'journal_entry', id: ENTRY },
      { type: 'file', id: FILE },
      { type: 'extraction', id: FILE },
      { type: 'proposal', id: P1 },
    ];
    for (const { type, id } of cases) {
      const qc = new QueryClient();
      const checklistKey = orpc.financeMonthEnd.citEvidenceChecklist.queryKey({ input: { month: '2026-09' } });
      const summaryKey = [
        ...orpc.financeMonthEnd.citEvidenceSummary.queryKey({ input: { month: '2026-09', lang: 'vi' } }),
        'digest-1',
      ] as const;
      const meKey = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      seed(checklistKey);
      seed(summaryKey);
      seed(meKey);

      await invalidateHint(qc, { type, id });
      expect(qc.getQueryState(checklistKey)?.isInvalidated, `${type} citEvidenceChecklist`).toBe(true);
      expect(qc.getQueryState(summaryKey)?.isInvalidated, `${type} citEvidenceSummary`).toBe(false);
      expect(qc.getQueryState(meKey)?.isInvalidated, `${type} me`).toBe(false);
    }
  });

  it('document, journal_entry, file, extraction, and proposal: invalidate tbSupportingRollForward and taxAuditDossierPreview only, never taxAuditDossierReadiness (#11097)', async () => {
    const cases: ReadonlyArray<{ type: 'document' | 'journal_entry' | 'file' | 'extraction' | 'proposal'; id: string }> = [
      { type: 'document', id: DOC },
      { type: 'journal_entry', id: ENTRY },
      { type: 'file', id: FILE },
      { type: 'extraction', id: FILE },
      { type: 'proposal', id: P1 },
    ];
    for (const { type, id } of cases) {
      const qc = new QueryClient();
      const rollForwardKey = orpc.financeMonthEnd.tbSupportingRollForward.queryKey({ input: { month: '2026-10' } });
      const previewKey = orpc.financeMonthEnd.taxAuditDossierPreview.queryKey({
        input: { scope: 'month', period: '2026-10' },
      });
      const readinessKey = [
        ...orpc.financeMonthEnd.taxAuditDossierReadiness.queryKey({
          input: { scope: 'month', period: '2026-10', lang: 'vi' },
        }),
        'dossier-digest-1',
      ] as const;
      const meKey = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      seed(rollForwardKey);
      seed(previewKey);
      seed(readinessKey);
      seed(meKey);

      await invalidateHint(qc, { type, id });
      expect(qc.getQueryState(rollForwardKey)?.isInvalidated, `${type} tbSupportingRollForward`).toBe(true);
      expect(qc.getQueryState(previewKey)?.isInvalidated, `${type} taxAuditDossierPreview`).toBe(true);
      expect(qc.getQueryState(readinessKey)?.isInvalidated, `${type} taxAuditDossierReadiness`).toBe(false);
      expect(qc.getQueryState(meKey)?.isInvalidated, `${type} me`).toBe(false);
    }
  });

  it('journal_entry and proposal: invalidate fixedAssets.capitalizationGuard base queries only, never includeAi: true (#11045)', async () => {
    for (const type of ['journal_entry', 'proposal'] as const) {
      const qc = new QueryClient();
      const baseExplicitKey = orpc.fixedAssets.capitalizationGuard.queryKey({
        input: { period: '2026-10', includeAi: false, language: 'vi' },
      });
      const baseDefaultKey = orpc.fixedAssets.capitalizationGuard.queryKey({
        input: { period: '2026-10', language: 'vi' },
      });
      const aiKey = [
        ...orpc.fixedAssets.capitalizationGuard.queryKey({
          input: { period: '2026-10', includeAi: true, language: 'vi' },
        }),
        'fp-1',
      ] as const;
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      for (const key of [baseExplicitKey, baseDefaultKey, aiKey]) {
        seed(key);
      }

      await invalidateHint(qc, { type, id: type === 'journal_entry' ? ENTRY : P1 });
      expect(qc.getQueryState(baseExplicitKey)?.isInvalidated, `${type} baseExplicit`).toBe(true);
      expect(qc.getQueryState(baseDefaultKey)?.isInvalidated, `${type} baseDefault`).toBe(true);
      expect(qc.getQueryState(aiKey)?.isInvalidated, `${type} includeAi:true`).toBe(false);
    }
  });

  it('journal_entry, document, and proposal: invalidate financeInventoryHealth.workbench only, never commentary (#11098)', async () => {
    for (const type of ['journal_entry', 'document', 'proposal'] as const) {
      const qc = new QueryClient();
      const workbenchKey = orpc.financeInventoryHealth.workbench.queryKey({
        input: { period: '2026-11' },
      });
      const commentaryKey = [
        ...orpc.financeInventoryHealth.commentary.queryKey({
          input: { period: '2026-11', lang: 'vi' },
        }),
        'fp-inv-1',
      ] as const;
      const meKey = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      for (const key of [workbenchKey, commentaryKey, meKey]) {
        seed(key);
      }

      const id = type === 'journal_entry' ? ENTRY : type === 'document' ? DOC : P1;
      await invalidateHint(qc, { type, id });
      expect(qc.getQueryState(workbenchKey)?.isInvalidated, `${type} workbench`).toBe(true);
      expect(qc.getQueryState(commentaryKey)?.isInvalidated, `${type} commentary`).toBe(false);
      expect(qc.getQueryState(meKey)?.isInvalidated, `${type} me`).toBe(false);
    }
  });

  it('journal_entry and document: invalidate financeSalesOrders.settlement for live order chips (#9223)', async () => {
    for (const type of ['journal_entry', 'document'] as const) {
      const qc = new QueryClient();
      const settlementKey = orpc.financeSalesOrders.settlement.queryKey({ input: { orderIds: [P1] } });
      const meKey = orpc.me.get.queryKey();
      const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
      seed(settlementKey, { items: [] });
      seed(meKey);
      await invalidateHint(qc, { type, id: type === 'journal_entry' ? ENTRY : DOC });
      expect(qc.getQueryState(settlementKey)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(meKey)?.isInvalidated).toBe(false);
    }
  });

  it('crm_deal and crm_party: invalidate salesOrders queries used by settlement chips (#9223)', async () => {
    const qc = new QueryClient();
    const byDealKey = orpc.crm.salesOrders.byDeal.queryKey({ input: { dealId: DEAL } });
    const otherDealKey = orpc.crm.salesOrders.byDeal.queryKey({ input: { dealId: DEAL2 } });
    const listContactKey = orpc.crm.salesOrders.list.queryKey({ input: { partyId: CONTACT, status: 'confirmed', limit: 100 } });
    const listOtherKey = orpc.crm.salesOrders.list.queryKey({ input: { partyId: CONTACT2, status: 'confirmed', limit: 100 } });
    const seed = (key: QueryKey, value: unknown = {}) => qc.setQueryData(key, value);
    for (const k of [byDealKey, otherDealKey, listContactKey, listOtherKey]) seed(k);

    await invalidateHint(qc, { type: 'crm_deal', id: DEAL });
    expect(qc.getQueryState(byDealKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherDealKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(listContactKey)?.isInvalidated).toBe(true);

    seed(listContactKey);
    seed(listOtherKey);
    await invalidateHint(qc, { type: 'crm_party', id: CONTACT });
    expect(qc.getQueryState(listContactKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(listOtherKey)?.isInvalidated).toBe(false);
  });

  it('social_post: the calendar, that post and the queues', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'social_post', id: SOCIAL });
    expect(stale()).toEqual(['socialList', 'socialPost', 'socialQueue', 'socialSlots']);
  });

  it('social_notification: only the notification list (#637)', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'social_notification', id: SOCIAL });
    expect(stale()).toEqual(['socialNotifications']);
  });

  it('todo: invalidates to-do lists, personal list registry, and linked record notes panels (#2595, #3558)', async () => {
    const qc = new QueryClient();
    const todos = orpc.notes.todos.list.queryKey({ input: { view: 'open', limit: 20 } });
    const lists = orpc.notes.todos.lists.list.queryKey({ input: {} });
    const panel = orpc.notes.panel.queryKey({ input: { targetType: 'kernel.task', targetId: P1 } });
    const note = orpc.notes.get.queryKey({ input: { noteId: P2 } });
    const seed = (key: QueryKey) => qc.setQueryData(key, {});
    for (const key of [todos, lists, panel, note]) seed(key);
    await invalidateHint(qc, { type: 'todo', id: '0190a000-0000-7000-8000-0000000000a1' });
    expect(qc.getQueryState(todos)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(lists)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(panel)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(note)?.isInvalidated).toBe(false);
  });

  it('home_layout: invalidates only overview.homeLayout.get (#4925)', async () => {
    const qc = new QueryClient();
    const homeLayout = orpc.overview.homeLayout.get.queryKey({ input: {} });
    const me = orpc.me.get.queryKey();
    const org = orpc.org.get.queryKey();
    const seed = (key: QueryKey) => qc.setQueryData(key, {});
    for (const key of [homeLayout, me, org]) seed(key);
    await invalidateHint(qc, { type: 'home_layout', id: P1 });
    expect(qc.getQueryState(homeLayout)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(me)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(org)?.isInvalidated).toBe(false);
  });

  it('nav_prefs: invalidates only navPrefs.get (#12196)', async () => {
    const qc = new QueryClient();
    const navPrefs = orpc.navPrefs.get.queryKey();
    const me = orpc.me.get.queryKey();
    const org = orpc.org.get.queryKey();
    const seed = (key: QueryKey) => qc.setQueryData(key, {});
    for (const key of [navPrefs, me, org]) seed(key);
    await invalidateHint(qc, { type: 'nav_prefs', id: P1 });
    expect(qc.getQueryState(navPrefs)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(me)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(org)?.isInvalidated).toBe(false);
  });

  it('org_apps: invalidates both org.apps and overview.homeLayout.get (#4925)', async () => {
    const qc = new QueryClient();
    const orgApps = orpc.org.apps.queryKey();
    const homeLayout = orpc.overview.homeLayout.get.queryKey({ input: {} });
    const me = orpc.me.get.queryKey();
    const seed = (key: QueryKey) => qc.setQueryData(key, {});
    for (const key of [orgApps, homeLayout, me]) seed(key);
    await invalidateHint(qc, { type: 'org_apps', id: P1 });
    expect(qc.getQueryState(orgApps)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(homeLayout)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(me)?.isInvalidated).toBe(false);
  });

  it('conversation: invalidates lists (not olderPage slices), counts, postCounts, youtubeComments, and only that thread (or all on STREAM_HINT_MANY_ID) (#8202)', async () => {
    const CONV1 = '0190a000-0000-7000-8000-000000000071';
    const CONV2 = '0190a000-0000-7000-8000-000000000072';
    const qc = new QueryClient();
    const list = orpc.conversations.list.infiniteKey({ input: () => ({ status: 'new', limit: 50 }), initialPageParam: undefined });
    const searchList = orpc.conversations.list.infiniteKey({ input: () => ({ status: 'new', q: 'ship', limit: 50 }), initialPageParam: undefined });
    const olderSlice = orpc.conversations.list.queryKey({ input: { status: 'new', q: 'ship', limit: 50, olderPage: 1 } });
    const counts = orpc.conversations.counts.queryKey({ input: {} });
    const postCounts = orpc.conversations.postCounts.queryKey({ input: { posts: [{ connectionId: P1, externalPostId: 'post-1' }] } });
    const youtube = orpc.conversations.youtubeComments.queryKey({ input: {} });
    const workloadDigest = orpc.conversations.workloadDigest.queryKey({ input: { days: 7 } });
    const hotLeads = [['crm', 'dyCskh', 'hotLeads'], 'org-a', `${CONV1}:1`] as const;
    const hotLeadsOther = [['crm', 'dyCskh', 'hotLeads'], 'org-a', `${CONV2}:1`] as const;
    const thread1 = orpc.conversations.get.queryKey({ input: { conversationId: CONV1 } });
    const thread2 = orpc.conversations.get.queryKey({ input: { conversationId: CONV2 } });
    const me = orpc.me.get.queryKey();
    const seed = (key: QueryKey) => qc.setQueryData(key, {});
    for (const key of [list, searchList, olderSlice, counts, postCounts, youtube, workloadDigest, hotLeads, hotLeadsOther, thread1, thread2, me]) seed(key);
    await invalidateHint(qc, { type: 'conversation', id: CONV1 });
    expect(qc.getQueryState(list)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(searchList)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(olderSlice)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(counts)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(postCounts)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(youtube)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(workloadDigest)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(hotLeads)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(hotLeadsOther)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(thread1)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(thread2)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(me)?.isInvalidated).toBe(false);

    // Bulk sentinel invalidates every open thread as well and flags full refresh.
    clearConversationFullRefreshState();
    await invalidateHint(qc, { type: 'conversation_message', id: CONV1 });
    expect(needsConversationFullRefresh(CONV1)).toBe(true);
    await invalidateHint(qc, { type: 'conversation', id: STREAM_HINT_MANY_ID });
    expect(qc.getQueryState(thread2)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(hotLeadsOther)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(olderSlice)?.isInvalidated).toBe(false);
    expect(needsConversationFullRefresh(CONV2)).toBe(true);
    expect(parseHintEvent(JSON.stringify({ type: 'conversation', id: CONV1 }))).toEqual({ type: 'conversation', id: CONV1 });
    expect(parseHintEvent(JSON.stringify({ type: 'conversation_message', id: CONV1 }))).toEqual({ type: 'conversation_message', id: CONV1 });
    clearConversationFullRefreshState();
  });

  it('conversation: refreshes open thread when a sibling in others, same-contact list row, or uncached new thread changes, while skipping known unrelated contacts (#8202)', async () => {
    const OPEN = '0190a000-0000-7000-8000-000000000081';
    const SIBLING = '0190a000-0000-7000-8000-000000000082';
    const OTHER_CONTACT_THREAD = '0190a000-0000-7000-8000-000000000083';
    const NEW_UNCACHED_THREAD = '0190a000-0000-7000-8000-000000000084';
    const ID_A = '0190a000-0000-7000-8000-000000000091';
    const ID_B = '0190a000-0000-7000-8000-000000000092';
    const qc = new QueryClient();
    const listKey = orpc.conversations.list.infiniteKey({ input: () => ({ status: 'new', limit: 50 }), initialPageParam: undefined });
    const openKey = orpc.conversations.get.queryKey({ input: { conversationId: OPEN } });
    const seed = (key: QueryKey, data: unknown) => qc.setQueryData(key, data);

    const resetCache = () => {
      seed(listKey, {
        pages: [
          {
            conversations: [
              { id: OPEN, contact: { identityId: ID_A } },
              { id: OTHER_CONTACT_THREAD, contact: { identityId: ID_B } },
            ],
            more: false,
          },
        ],
        pageParams: [undefined],
      });
      seed(openKey, {
        conversation: { id: OPEN, contact: { identityId: ID_A } },
        others: [{ id: SIBLING }],
      });
    };

    // Known unrelated contact in cached list does NOT invalidate open thread.
    resetCache();
    await invalidateHint(qc, { type: 'conversation', id: OTHER_CONTACT_THREAD });
    expect(qc.getQueryState(openKey)?.isInvalidated).toBe(false);

    // Sibling thread in `others` DOES invalidate open thread (incrementally, without flagging open thread for full refresh).
    clearConversationFullRefreshState();
    resetCache();
    await invalidateHint(qc, { type: 'conversation_message', id: SIBLING });
    expect(qc.getQueryState(openKey)?.isInvalidated).toBe(true);
    expect(needsConversationFullRefresh(SIBLING)).toBe(true);

    // Brand-new thread not yet in cached list invalidates open thread so ContactPanel discovers a new sibling.
    resetCache();
    await invalidateHint(qc, { type: 'conversation', id: NEW_UNCACHED_THREAD });
    expect(qc.getQueryState(openKey)?.isInvalidated).toBe(true);
    clearConversationFullRefreshState();
  });

  it('conversation and conversation_message: selectively invalidate only cached crm.deals.timeline queries containing that conversation (or all on STREAM_HINT_MANY_ID) (#9602)', async () => {
    const CONV1 = '0190a000-0000-7000-8000-000000000075';
    const CONV2 = '0190a000-0000-7000-8000-000000000076';
    const qc = new QueryClient();
    const matchingTimeline = orpc.crm.deals.timeline.queryKey({ input: { dealId: DEAL, filter: 'all', limit: 25 } });
    const otherTimeline = orpc.crm.deals.timeline.queryKey({ input: { dealId: DEAL2, filter: 'all', limit: 25 } });
    const emptyTimeline = orpc.crm.deals.timeline.queryKey({ input: { dealId: P1, filter: 'all', limit: 25 } });
    const seed = (key: QueryKey, data: unknown) => qc.setQueryData(key, data);

    const resetTimelines = () => {
      seed(matchingTimeline, {
        items: [{ source: 'conversation', id: CONV1, conversationId: CONV1 }],
        nextCursor: null,
      });
      seed(otherTimeline, {
        items: [
          { source: 'conversation', id: CONV2, conversationId: CONV2 },
          // Same UUID on a non-conversation source must not false-match.
          { source: 'activity', id: CONV1 },
        ],
        nextCursor: null,
      });
      seed(emptyTimeline, { items: [], nextCursor: null });
    };

    for (const type of ['conversation', 'conversation_message'] as const) {
      resetTimelines();
      await invalidateHint(qc, { type, id: CONV1 });
      expect(qc.getQueryState(matchingTimeline)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(otherTimeline)?.isInvalidated).toBe(false);
      expect(qc.getQueryState(emptyTimeline)?.isInvalidated).toBe(false);
    }

    resetTimelines();
    await invalidateHint(qc, { type: 'conversation', id: STREAM_HINT_MANY_ID });
    expect(qc.getQueryState(matchingTimeline)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherTimeline)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(emptyTimeline)?.isInvalidated).toBe(true);
    clearConversationFullRefreshState();
  });

  it('crm_deal: the deal board and list, that deal, the contacts\' deals and the contacts list (#3293)', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'crm_deal', id: DEAL });
    expect(stale()).toEqual(['contactList', 'contactTimeline', 'dealBoard', 'dealGet', 'dealList', 'dealsOfContact', 'dealsOfOtherContact', 'nextSteps', 'otherTimeline']);
  });

  it('crm_party: the contacts, the deal cards, and that contact\'s own panels only (#3293)', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'crm_party', id: CONTACT });
    expect(stale()).toEqual(['companyPeople', 'contactList', 'contactSearch', 'contactTimeline', 'dealBoard', 'dealGet', 'dealGetOther', 'dealList', 'dealsOfContact']);
  });

  it('a bulk crm hint (the nil id) re-reads every view of its type, whichever row a panel is about (#3423)', async () => {
    const party = seeded();
    await invalidateHint(party.qc, { type: 'crm_party', id: STREAM_HINT_MANY_ID });
    expect(party.stale()).toEqual(['companyPeople', 'contactList', 'contactSearch', 'contactTimeline', 'dealBoard', 'dealGet', 'dealGetOther', 'dealList', 'dealsOfContact', 'dealsOfOtherContact', 'otherTimeline']);
    const deal = seeded();
    await invalidateHint(deal.qc, { type: 'crm_deal', id: STREAM_HINT_MANY_ID });
    expect(deal.stale()).toEqual(['contactList', 'contactTimeline', 'dealBoard', 'dealGet', 'dealGetOther', 'dealList', 'dealsOfContact', 'dealsOfOtherContact', 'nextSteps', 'otherTimeline']);
    expect(parseHintEvent(JSON.stringify({ type: 'crm_party', id: STREAM_HINT_MANY_ID }))).toEqual({ type: 'crm_party', id: STREAM_HINT_MANY_ID });
  });

  it('crm hints leave the finance vendors and customers, Social and the apps list alone', async () => {
    for (const type of ['crm_deal', 'crm_party'] as const) {
      const { qc, stale } = seeded();
      await invalidateHint(qc, { type, id: DEAL });
      for (const name of ['parties', 'customers', 'socialList', 'socialPost', 'inboxPending', 'journal', 'documents', 'me', 'org']) expect(stale(), `${type} ${name}`).not.toContain(name);
    }
  });

  it('with crm off no crm query is cached, so a crm hint refreshes nothing and fetches nothing (#3293)', async () => {
    // An org without the crm app shows no CRM screen: its cache holds the other apps' queries only (the server drops the hints of an app that is off as well).
    const qc = new QueryClient();
    const finance: QueryKey = orpc.documents.list.queryKey({ input: {} });
    const social: QueryKey = orpc.social.posts.list.queryKey({ input: {} });
    qc.setQueryData(finance, {});
    qc.setQueryData(social, {});
    await invalidateHint(qc, { type: 'crm_deal', id: DEAL });
    await invalidateHint(qc, { type: 'crm_party', id: CONTACT });
    expect(qc.getQueryCache().getAll().map((q) => q.queryKey)).toEqual([finance, social]);
    expect(qc.getQueryState(finance)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(social)?.isInvalidated).toBe(false);
  });

  it('never touches unrelated queries', async () => {
    const { qc, stale } = seeded();
    await invalidateHint(qc, { type: 'proposal', id: '0190a000-0000-7000-8000-0000000000aa' });
    expect(stale()).not.toContain('me');
    expect(stale()).not.toContain('org');
    expect(stale()).not.toContain('detail1');
  });

  it('Home\'s contact attention block is read again with Home\'s list and on every crm hint, and not on an unrelated one (#5264)', async () => {
    const cases = [
      { hint: { type: 'proposal', id: P1 }, list: true, attention: true },
      { hint: { type: 'crm_deal', id: DEAL }, list: false, attention: true },
      { hint: { type: 'crm_party', id: CONTACT }, list: false, attention: true },
      { hint: { type: 'social_post', id: SOCIAL }, list: false, attention: false },
    ] as const;
    for (const { hint, list, attention } of cases) {
      const qc = new QueryClient();
      const todayList: QueryKey = orpc.today.list.queryKey();
      const contactAttention: QueryKey = orpc.today.contactAttention.queryKey();
      const me: QueryKey = orpc.me.get.queryKey();
      for (const key of [todayList, contactAttention, me]) qc.setQueryData(key, {});
      await invalidateHint(qc, hint);
      expect(qc.getQueryState(todayList)?.isInvalidated, `${hint.type} today.list`).toBe(list);
      expect(qc.getQueryState(contactAttention)?.isInvalidated, `${hint.type} today.contactAttention`).toBe(attention);
      expect(qc.getQueryState(me)?.isInvalidated, `${hint.type} me`).toBe(false);
    }
  });
});

describe('event parsing', () => {
  it('accepts the crm hint types with a uuid id only (#3293)', () => {
    expect(parseHintEvent(JSON.stringify({ type: 'crm_deal', id: DEAL }))).toEqual({ type: 'crm_deal', id: DEAL });
    expect(parseHintEvent(JSON.stringify({ type: 'crm_party', id: CONTACT }))).toEqual({ type: 'crm_party', id: CONTACT });
    expect(parseHintEvent(JSON.stringify({ type: 'crm.deal', id: DEAL }))).toBeNull();
    expect(parseHintEvent(JSON.stringify({ type: 'crm_deal', id: 'not-a-uuid' }))).toBeNull();
  });

  it('accepts a known type with a uuid id only', () => {
    expect(parseHintEvent(JSON.stringify({ type: 'proposal', id: P1 }))).toEqual({ type: 'proposal', id: P1 });
    expect(parseHintEvent(JSON.stringify({ type: 'proposal', id: P1, extra: 1 }))).toEqual({ type: 'proposal', id: P1 });
    expect(parseHintEvent(JSON.stringify({ type: 'secret', id: P1 }))).toBeNull();
    expect(parseHintEvent(JSON.stringify({ type: 'proposal', id: 'x' }))).toBeNull();
    expect(parseHintEvent('not json')).toBeNull();
  });

  it('reads a close reason, unknown ones as unavailable', () => {
    expect(parseCloseEvent(JSON.stringify({ reason: 'membership' }))).toBe('membership');
    expect(parseCloseEvent(JSON.stringify({ reason: 'whatever' }))).toBe('unavailable');
    expect(parseCloseEvent('')).toBe('unavailable');
  });
});

class FakeEventSource implements EventSourceLike {
  readonly listeners = new Map<string, (event: { data?: string }) => void>();
  closed = false;
  onerror: ((event: unknown) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: (event: { data?: string }) => void) {
    this.listeners.set(type, listener);
  }
  close() {
    this.closed = true;
  }
  fire(type: string, data: unknown = {}) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) });
  }
}

function harness(ticket: () => Promise<string> = async () => `t${Math.random()}`) {
  const sources: FakeEventSource[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const calls = { hints: [] as unknown[], resyncs: 0, access: [] as string[], live: [] as boolean[] };
  let clock = 0;
  const stop = startStreamClient({
    ticket,
    open: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
    hint: (h) => void calls.hints.push(h),
    resync: () => void calls.resyncs++,
    accessChanged: (r) => void calls.access.push(r),
    live: (l) => void calls.live.push(l),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
    now: () => clock,
    random: () => 1,
  });
  const fireTimer = async () => {
    const timer = timers.shift();
    timer?.fn();
    await vi.waitFor(() => undefined);
    return timer?.ms;
  };
  return { sources, timers, calls, stop, fireTimer, advance: (ms: number) => (clock += ms) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('startStreamClient', () => {
  it('opens with a ticket, passes hints on, and resyncs after a reconnect', async () => {
    const h = harness(async () => 'abc');
    await tick();
    expect(h.sources[0]?.url).toBe('/api/stream?ticket=abc');
    h.sources[0]?.fire('ready', { recheckSeconds: 30 });
    expect(h.calls.live).toEqual([true]);
    expect(h.calls.resyncs).toBe(0);
    h.sources[0]?.fire('invalidate', { type: 'file', id: FILE });
    h.sources[0]?.fire('invalidate', { type: 'bogus', id: FILE });
    expect(h.calls.hints).toEqual([{ type: 'file', id: FILE }]);

    // A dropped connection never reuses the spent ticket: it closes and reconnects with a new one.
    h.sources[0]?.onerror?.({});
    expect(h.sources[0]?.closed).toBe(true);
    expect(h.calls.live).toEqual([true, false]);
    expect(h.timers[0]?.ms).toBe(RECONNECT_MIN_MS);
    await h.fireTimer();
    await tick();
    expect(h.sources).toHaveLength(2);
    h.sources[1]?.fire('ready');
    expect(h.calls.resyncs).toBe(1);
    h.stop();
    expect(h.sources[1]?.closed).toBe(true);
  });

  it('backs off while streams keep failing, and resets after a stable one', async () => {
    const h = harness();
    await tick();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.sources.at(-1)?.fire('ready');
      h.sources.at(-1)?.fire('close', { reason: 'unavailable' });
      delays.push((await h.fireTimer()) as number);
      await tick();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    h.sources.at(-1)?.fire('ready');
    h.advance(60_000);
    h.sources.at(-1)?.fire('close', { reason: 'expired' });
    expect(h.timers[0]?.ms).toBe(RECONNECT_MIN_MS);
    h.stop();
  });

  it('on an access reason, lets the app re-check and waits before reconnecting', async () => {
    const h = harness();
    await tick();
    h.sources[0]?.fire('ready');
    h.sources[0]?.fire('close', { reason: 'membership' });
    expect(h.calls.access).toEqual(['membership']);
    expect(h.timers[0]?.ms).toBe(ACCESS_RETRY_MS);
    // The error that follows the server's close is ignored.
    h.sources[0]?.onerror?.({});
    expect(h.timers).toHaveLength(1);
    h.stop();
  });

  it('keeps polling when the deployment has no stream, and retries later when refused', async () => {
    const off = harness(async () => Promise.reject(Object.assign(new Error('off'), { status: 404 })));
    await tick();
    expect(off.sources).toHaveLength(0);
    expect(off.timers).toHaveLength(0);
    const refused = harness(async () => Promise.reject(Object.assign(new Error('no'), { status: 403 })));
    await tick();
    expect(refused.timers[0]?.ms).toBe(ACCESS_RETRY_MS);
    refused.stop();
  });
});

describe('invalidateHints', () => {
  it('marks stale what any of the hints makes stale, in one pass', async () => {
    const { qc, stale } = seeded();
    await invalidateHints(qc, [{ type: 'journal_entry', id: ENTRY }, { type: 'notification', id: P1 }]);
    expect(stale()).toEqual(expect.arrayContaining(['journal', 'ledger', 'ledgerStatements', 'ledgerHtkkCheck']));
    const { qc: other, stale: otherStale } = seeded();
    await invalidateHints(other, []);
    expect(otherStale()).toEqual([]);
  });
});

describe('createHintBatcher', () => {
  afterEach(() => vi.useRealTimers());

  const hint = (id: string, type: 'journal_entry' | 'document' = 'journal_entry') => ({ type, id }) as const;

  function setup() {
    vi.useFakeTimers();
    const flushed: Array<Array<{ type: string; id: string }>> = [];
    const batch = createHintBatcher({ flush: (hints) => void flushed.push(hints) });
    return { flushed, batch };
  }

  it('sends a burst of hints as one flush after the quiet window, each record once', () => {
    const { flushed, batch } = setup();
    for (let i = 0; i < 50; i++) batch.add(hint(i % 2 === 0 ? ENTRY : DOC));
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(HINT_QUIET_MS - 1);
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toEqual([hint(ENTRY), hint(DOC)]);
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(1);
    vi.useRealTimers();
  });

  it('keeps waiting while hints keep coming, and flushes at the longest wait so a steady stream still refreshes', () => {
    const { flushed, batch } = setup();
    for (let elapsed = 0; elapsed < HINT_MAX_WAIT_MS; elapsed += HINT_QUIET_MS / 2) {
      batch.add(hint(ENTRY));
      vi.advanceTimersByTime(HINT_QUIET_MS / 2);
    }
    expect(flushed.length).toBeGreaterThanOrEqual(1);
    expect(flushed[0]).toEqual([hint(ENTRY)]);
    vi.useRealTimers();
  });

  it('flushes what waits at once on request, never drops it, and then waits for nothing', () => {
    const { flushed, batch } = setup();
    batch.add(hint(ENTRY));
    batch.add(hint(DOC, 'document'));
    batch.flush();
    expect(flushed).toEqual([[hint(ENTRY), hint(DOC, 'document')]]);
    batch.flush();
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(1);
    // A later hint starts a new window.
    batch.add(hint(ENTRY));
    vi.advanceTimersByTime(HINT_QUIET_MS);
    expect(flushed).toHaveLength(2);
    vi.useRealTimers();
  });

  it('invalidates documents.listPage on document and journal_entry hints (#8504)', async () => {
    const qc = new QueryClient();
    const key = orpc.documents.listPage.infiniteKey({ input: () => ({}), initialPageParam: undefined });
    qc.setQueryData(key, { pages: [], pageParams: [undefined] });
    await invalidateHint(qc, { type: 'document', id: DOC });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    const qc2 = new QueryClient();
    qc2.setQueryData(key, { pages: [], pageParams: [undefined] });
    await invalidateHint(qc2, { type: 'journal_entry', id: ENTRY });
    expect(qc2.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('invalidates external enrichment proposals list on crm_party hints (#9548)', async () => {
    const qc = new QueryClient();
    const pendingKey = orpc.crm.enrichment.externalProposals.list.queryKey({ input: { status: 'pending', limit: 50 } });
    const partyKey = orpc.crm.enrichment.externalProposals.list.queryKey({ input: { partyId: CONTACT, status: 'pending', limit: 50 } });
    const otherPartyKey = orpc.crm.enrichment.externalProposals.list.queryKey({ input: { partyId: DEAL, status: 'pending', limit: 50 } });
    for (const k of [pendingKey, partyKey, otherPartyKey]) qc.setQueryData(k, { items: [] });

    await invalidateHint(qc, { type: 'crm_party', id: CONTACT });
    expect(qc.getQueryState(pendingKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(partyKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherPartyKey)?.isInvalidated).toBe(false);
  });

  it('invalidates vouchers.printPayload on journal_entry and crm_party hints only (#14242)', async () => {
    for (const hint of [
      { type: 'journal_entry' as const, id: ENTRY },
      { type: 'crm_party' as const, id: CONTACT },
      { type: 'crm_party' as const, id: STREAM_HINT_MANY_ID },
      { type: 'crm_deal' as const, id: DEAL },
      { type: 'social_post' as const, id: SOCIAL },
    ]) {
      const qc = new QueryClient();
      const printPayloadKey = orpc.vouchers.printPayload.queryKey({ input: { id: P1 } });
      const meKey = orpc.me.get.queryKey();
      qc.setQueryData(printPayloadKey, {} as never);
      qc.setQueryData(meKey, {} as never);

      await invalidateHint(qc, hint);
      const expected = hint.type === 'journal_entry' || hint.type === 'crm_party';
      expect(qc.getQueryState(printPayloadKey)?.isInvalidated, `${hint.type} vouchers.printPayload`).toBe(expected);
      expect(qc.getQueryState(meKey)?.isInvalidated, `${hint.type} me`).toBe(false);
    }
  });

  it('document: invalidates only the matching vouchers.printPayload for purchase_document and purchase_document_void hints (#14262)', async () => {
    const qc = new QueryClient();
    const targetKey = orpc.vouchers.printPayload.queryKey({ input: { id: DOC } });
    const otherKey = orpc.vouchers.printPayload.queryKey({ input: { id: P2 } });
    const meKey = orpc.me.get.queryKey();
    qc.setQueryData(targetKey, {} as never);
    qc.setQueryData(otherKey, {} as never);
    qc.setQueryData(meKey, {} as never);

    await invalidateHint(qc, { type: 'document', id: DOC });
    expect(qc.getQueryState(targetKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(meKey)?.isInvalidated).toBe(false);
  });

  it('invalidates calendar.unifiedRange on todo, social_post, and org_apps hints (#13243)', async () => {
    for (const hint of [
      { type: 'todo' as const, id: P1 },
      { type: 'social_post' as const, id: SOCIAL },
      { type: 'org_apps' as const, id: P2 },
    ]) {
      const qc = new QueryClient();
      const calKey = orpc.calendar.unifiedRange.queryKey({
        input: {
          from: '2026-06-08T00:00:00.000Z',
          to: '2026-06-15T00:00:00.000Z',
          timeZone: 'Asia/Ho_Chi_Minh',
          layers: ['my_calendar', 'my_tasks', 'social_posts'],
        },
      });
      const openSlotsKey = orpc.calendar.findOpenSlots.queryKey({
        input: {
          from: '2026-06-08T00:00:00.000Z',
          to: '2026-06-15T00:00:00.000Z',
          timeZone: 'Asia/Ho_Chi_Minh',
          durationMin: 30,
        },
      });
      const meKey = orpc.me.get.queryKey();
      qc.setQueryData(calKey, {} as never);
      qc.setQueryData(openSlotsKey, {} as never);
      qc.setQueryData(meKey, {} as never);

      await invalidateHint(qc, hint);
      expect(qc.getQueryState(calKey)?.isInvalidated, `${hint.type} calendar.unifiedRange`).toBe(true);
      expect(qc.getQueryState(openSlotsKey)?.isInvalidated, `${hint.type} calendar.findOpenSlots`).toBe(
        hint.type === 'todo' || hint.type === 'org_apps',
      );
      expect(qc.getQueryState(meKey)?.isInvalidated, `${hint.type} me`).toBe(false);
    }
  });
});
