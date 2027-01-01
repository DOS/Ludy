// Realtime invalidation (issue #69, plan §9). The kernel's /api/stream sends ids of changed records, never their
// data; this tab marks the matching queries stale and TanStack Query re-fetches the visible ones through the normal
// authorized calls. While the stream is down the screens poll as before. No browser or API imports, so it is unit
// tested; stream-hook.ts wires it to EventSource and the query client.
import type { Query, QueryClient } from '@tanstack/react-query';
import { STREAM_CLOSE_REASONS, STREAM_HINT_MANY_ID, STREAM_HINT_TYPES, type StreamCloseReason, type StreamHint } from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { invalidateQueriesWithOptimisticGuard } from './cache-epoch.ts';
import { markAllConversationsFullRefresh, markConversationFullRefresh } from './conversation-detail-incremental.ts';

// oRPC query keys are [path, { type, input }], for example [['inbox', 'get'], { type: 'query', input: { id } }].
function pathOf(query: Query): string {
  const path = query.queryKey[0];
  return Array.isArray(path) ? path.join('.') : '';
}

function inputId(query: Query): unknown {
  const options = query.queryKey[1] as { input?: { id?: unknown } } | undefined;
  return options?.input?.id;
}

function isCapitalizationGuardBaseQuery(query: Query): boolean {
  const options = query.queryKey[1] as { input?: { includeAi?: unknown } } | undefined;
  return options?.input?.includeAi !== true;
}

interface InboxDetailData {
  file?: { id?: unknown } | null;
  readFromFile?: { id?: unknown } | null;
  result?: { documentId?: unknown; voidedDocumentId?: unknown; journalEntryId?: unknown; reversedEntryId?: unknown } | null;
}

function detail(query: Query): InboxDetailData | undefined {
  return query.state.data as InboxDetailData | undefined;
}

interface ConversationDetailCacheData {
  conversation?: { contact?: { identityId?: unknown } | null } | null;
  others?: ReadonlyArray<{ id?: unknown }> | null;
}

interface DealTimelineCacheData {
  items?: ReadonlyArray<{ source?: unknown; id?: unknown; conversationId?: unknown }> | null;
}

interface ConversationListCacheRow {
  id?: unknown;
  contact?: { identityId?: unknown } | null;
}

function collectKnownConversationContacts(queryClient: QueryClient, hints: readonly StreamHint[]): Map<string, string | null> | undefined {
  if (!hints.some((h) => h.type === 'conversation' || h.type === 'conversation_message')) return undefined;
  const map = new Map<string, string | null>();
  const cache = (queryClient as { getQueryCache?: () => { getAll: () => readonly Query[] } }).getQueryCache?.();
  if (!cache) return map;
  for (const query of cache.getAll()) {
    if (pathOf(query) !== 'conversations.list') continue;
    const data = query.state.data as
      | { pages?: ReadonlyArray<{ conversations?: readonly ConversationListCacheRow[] }>; conversations?: readonly ConversationListCacheRow[] }
      | undefined;
    const rows = data?.pages
      ? data.pages.flatMap((p) => (Array.isArray(p?.conversations) ? p.conversations : []))
      : Array.isArray(data?.conversations)
        ? data.conversations
        : [];
    for (const row of rows) {
      if (typeof row?.id === 'string') {
        map.set(row.id, typeof row.contact?.identityId === 'string' ? row.contact.identityId : null);
      }
    }
  }
  return map;
}

// Which cached queries a hint makes stale. Lists of the hint's kind, and the detail of that very record (by the id in
// its key, or the record it shows).
export function hintMatches(hint: StreamHint, query: Query, knownConversationContacts?: ReadonlyMap<string, string | null>): boolean {
  const path = pathOf(query);
  const { id } = hint;
  switch (hint.type) {
    case 'proposal':
      // files.batch: the intake list's files whose proposal still waits (#2009), so their chips follow its decision.
      // financeCashForecast: approving a supplier payment (a proposal) moves what the cash forecast counts as going out (its explain note follows the forecast facts fingerprint, #10782); financeMonthClose counts the proposals that still wait. A cancelled one is read again by the cards' own 60-second reads.
      // today.contactAttention: Home's contact attention block (#5264) is read again with Home's own list, so it never lags the list it sits beside.
      // fixedAssets.capitalizationGuard (base scan only): pending reclassification proposals update the candidate status without re-running includeAi (#11045).
      return (
        path === 'inbox.list' ||
        path === 'today.list' ||
        path === 'today.contactAttention' ||
        path === 'vy.activity.list' ||
        path === 'vy.activity.detail' ||
        path === 'vy.outputs.list' ||
        path === 'vy.routines.runProposals' ||
        path === 'vy.routines.runsList' ||
        path === 'vy.routines.runDetail' ||
        path === 'files.recent' ||
        path === 'files.batch' ||
        (path === 'inbox.get' && inputId(query) === id) ||
        path === 'financeCashForecast.get' ||
        path === 'financeMonthClose.get' ||
        path === 'financeMonthClose.explain' ||
        path === 'financeInventoryHealth.workbench' ||
        path === 'financeMonthEnd.citEvidenceChecklist' ||
        path === 'financeMonthEnd.tbSupportingRollForward' ||
        path === 'financeMonthEnd.taxAuditDossierPreview' ||
        path === 'financeCloseIntelligence.varianceMemo' ||
        path === 'financeCloseIntelligence.cashflowTaxTrends' ||
        path === 'financeCloseIntelligence.closeSummaryDraft' ||
        path === 'financePartnerConnect.partnerInbox' ||
        path === 'ads.autopilotState' ||
        path === 'ads.autopilotActions' ||
        (path === 'fixedAssets.capitalizationGuard' && isCapitalizationGuardBaseQuery(query))
      );
    case 'file':
    case 'extraction':
      // extraction carries the id of the file whose reading changed. files.batch: a re-read of a file the intake list
      // watches (#2032).
      // marketplace.staged, marketplace.incomeStaged: an order or income report read in the sandbox waits as a card until a member decides it (#2515, #2516).
      return path === 'files.recent' || path === 'files.staged' || path === 'marketplace.staged' || path === 'marketplace.incomeStaged' || path === 'files.batch' || path === 'inbox.list' || path === 'vy.activity.list' || path === 'vy.activity.detail' || path === 'vy.outputs.list' || path === 'financeMonthEnd.citEvidenceChecklist' || path === 'financeMonthEnd.tbSupportingRollForward' || path === 'financeMonthEnd.taxAuditDossierPreview' || (path === 'inbox.get' && (detail(query)?.file?.id === id || detail(query)?.readFromFile?.id === id));
    case 'journal_entry': {
      // The ledger reports (#321) read every posted entry, so any new one changes them. A voucher (#327) is posted, and
      // shown as reversed, with an entry.
      // The customers screen (#670) shows each customer's balance on 131.
      if (
        path === 'journal.list' ||
        path === 'documents.list' ||
        path === 'documents.listPage' ||
        path === 'ledger.period' ||
        path === 'ledger.account' ||
        // The statements (B01, B02 and the like), line drilldown, and the HTKK check read the same entries too (#8172, #11045).
        path === 'ledger.statements' ||
        path === 'ledger.statementLineDrilldown' ||
        path === 'ledger.statementsHtkkCheck' ||
        path === 'vouchers.list' ||
        // The print view of one voucher (#6814) and printable sheet (#14236) show it as reversed once its entry is.
        path === 'vouchers.get' ||
        path === 'vouchers.printPayload' ||
        path === 'parties.customers' ||
        // The Kế toán overview (#2631) and the coworker's sentence on it read the same entries.
        path === 'financeOverview.get' ||
        path === 'financeCfoFlash.draft' ||
        path === 'financeCloseIntelligence.varianceMemo' ||
        path === 'financeCloseIntelligence.cashflowTaxTrends' ||
        path === 'financeCloseIntelligence.closeSummaryDraft' ||
        path === 'financeOverview.explain' ||
        // The Home money tiles (#4785) read the same entries: what customers owe (131), what the org owes (331) and the bank accounts (112).
        path === 'financeHomeMoney.get' ||
        // Wave 1B-4 (#9223) sales order settlement chips depend on 131 receivables and payments.
        path === 'financeSalesOrders.settlement' ||
        // Wave 7C-2B (#11011, #11045) working capital workbench, Wave 8C-2 (#11098) inventory health workbench, and Wave 7A supplier risk / cross-audit read posted entries.
        path === 'financeWorkingCapital.workbench' ||
        path === 'financeInventoryHealth.workbench' ||
        path === 'financeMonthEnd.supplierRisk' ||
        path === 'financeMonthEnd.crossAudit' ||
        path === 'financeMonthEnd.citEvidenceChecklist' ||
        path === 'financeMonthEnd.tbSupportingRollForward' ||
        path === 'financeMonthEnd.taxAuditDossierPreview' ||
        path === 'financeCloseIntelligence.varianceMemo' ||
        path === 'financeCloseIntelligence.cashflowTaxTrends' ||
        path === 'financeCloseIntelligence.closeSummaryDraft' ||
        // The cash forecast reads the same entries (cash, receivables, payables), and its explain note follows the forecast facts fingerprint (#10782); the month-close checklist counts bank lines settled by vouchers, settlements and payouts recorded, and the period lock, all of which are entries.
        path === 'financeCashForecast.get' ||
        path === 'financeMonthClose.get' ||
        path === 'financeMonthClose.explain' ||
        // The year-end checklist reads the same entries (balances, depreciation, the closing entry, the lock).
        path === 'financeYearEnd.get' ||
        path === 'financeYearEnd.explain' ||
        // Circular 45 capitalization guard base scan only (includeAi: true follows candidateFingerprint, #10817, #11045).
        (path === 'fixedAssets.capitalizationGuard' && isCapitalizationGuardBaseQuery(query))
      )
        return true;
      if (path === 'journal.get') return inputId(query) === id;
      const result = detail(query)?.result;
      return path === 'inbox.get' && (result?.journalEntryId === id || result?.reversedEntryId === id);
    }
    case 'document': {
      // The sales invoice number gaps (#2140), statement drilldown, working capital workbench, and supplier risk / cross-audit scans read recorded documents (#11045).
      if (
        path === 'documents.list' ||
        path === 'documents.listPage' ||
        path === 'parties.list' ||
        path === 'parties.vendors' ||
        path === 'parties.pick' ||
        path === 'parties.customers' ||
        path === 'vat.salesNumberGaps' ||
        path === 'financeSalesOrders.settlement' ||
        path === 'ledger.statementLineDrilldown' ||
        path === 'financeWorkingCapital.workbench' ||
        path === 'financeInventoryHealth.workbench' ||
        path === 'financeMonthEnd.supplierRisk' ||
        path === 'financeMonthEnd.crossAudit' ||
        path === 'financeMonthEnd.citEvidenceChecklist' ||
        path === 'financeMonthEnd.tbSupportingRollForward' ||
        path === 'financeMonthEnd.taxAuditDossierPreview' ||
        path === 'financeCloseIntelligence.varianceMemo' ||
        path === 'financeCloseIntelligence.cashflowTaxTrends' ||
        path === 'financeCloseIntelligence.closeSummaryDraft'
      )
        return true;
      // purchase_document and purchase_document_void emit `document` hints keyed by document id (#14262);
      // scope invalidation to that voucher's printPayload so unrelated cached sheets stay fresh.
      if (path === 'vouchers.printPayload') return inputId(query) === id;
      const result = detail(query)?.result;
      return path === 'inbox.get' && (result?.documentId === id || result?.voidedDocumentId === id);
    }
    case 'social_post': {
      // The calendar, that post, and the queues whose free slots a schedule change moves (and the calendar's open slots, #1158, #13243).
      if (
        path === 'social.posts.list' ||
        path === 'social.queues.get' ||
        path === 'social.queues.openSlots' ||
        path === 'calendar.unifiedRange'
      )
        return true;
      const options = query.queryKey[1] as { input?: { postId?: unknown } } | undefined;
      return path === 'social.posts.get' && options?.input?.postId === id;
    }
    // A notification written or read (#637), of anyone in the org: the bell reads its own again, and the publishing hold
    // banner (#946), since a hold's start and end come with one.
    case 'social_notification':
      return path === 'social.notifications.list' || path === 'social.publishing.get';
    // The kernel's own (#671): the bell in the org shell reads them again.
    case 'notification':
      return path === 'notifications.list';
    // A member's note (#1671): the notes lists and panels read again, and that note.
    case 'note':
      return path.startsWith('notes.');
    // The org's owner switched an app on or off (ADR-0053): the menus, every screen's app list, Global Home layout, and unified calendar layers read again (#4925, #13243, #13333).
    case 'org_apps':
      return path === 'org.apps' || path === 'overview.homeLayout.get' || path === 'calendar.unifiedRange' || path === 'calendar.findOpenSlots';
    // A member's own to-do (#1673): their to-do lists, calendar overlays (#6751, #13243, #13333), and linked record notes panels (#2595) read again.
    case 'todo':
      return path.startsWith('notes.todos.') || path === 'notes.panel' || path === 'calendar.get' || path === 'calendar.unifiedRange' || path === 'calendar.findOpenSlots';
    // A deal created, changed, moved or deleted by anyone in the org (#3293): the deal board and list, the deal of that id, a contact's deals and timeline (the hint does not name
    // the party, so every contact's panel reads again), the deals' next steps and the contacts list, which counts each contact's open deals.
    case 'crm_deal': {
      // today.contactAttention: Home's contact attention block (#5264) reads the deals' quotes and next steps, and names no contact in its key.
      if (path === 'crm.deals.board' || path === 'crm.deals.list' || path === 'crm.deals.forecast' || path === 'crm.deals.analytics' || path === 'crm.deals.byParty' || path === 'crm.pipeline.list' || path === 'crm.targets.progress' || path === 'crm.contacts.list' || path === 'crm.contacts.attention' || path === 'crm.salesOrders.list' || path === 'today.contactAttention' || path === 'parties.timeline' || path === 'crm.dyCskh.staleDealsList' || path.startsWith('crm.nextSteps.')) return true;
      const options = query.queryKey[1] as { input?: { dealId?: unknown } } | undefined;
      return (path === 'crm.deals.get' || path === 'crm.deals.timeline' || path === 'crm.salesOrders.byDeal') && (id === STREAM_HINT_MANY_ID || options?.input?.dealId === id);
    }
    // A party's contact details changed (#3293): the contacts list and the contact pickers, the deal cards, list and details, which show the contact's name, and that contact's own panels.
    // crm.contacts alone is the key of the people of a company and of a person's company suggestions, which sit under the contacts' own key (company-link.tsx).
    case 'crm_party': {
      // today.contactAttention: Home's contact attention block (#5264) names no contact in its key, so a change to any contact (a merge included) reads it again.
      // vouchers.printPayload: printable voucher sheets embed counterparty name/address and key only by voucher id (#14242).
      if (path === 'crm.contacts' || path === 'crm.contacts.list' || path === 'crm.contacts.hygieneBatch' || path === 'crm.enrichment.hygiene' || path === 'crm.parties.search' || path === 'crm.deals.board' || path === 'crm.deals.list' || path === 'crm.deals.get' || path === 'crm.deals.timeline' || path === 'crm.dyCskh.staleDealsList' || path === 'today.contactAttention' || path === 'vouchers.printPayload') return true;
      const options = query.queryKey[1] as { input?: { partyId?: unknown } } | undefined;
      if (path === 'crm.enrichment.externalProposals.list') {
        return id === STREAM_HINT_MANY_ID || !options?.input?.partyId || options?.input?.partyId === id;
      }
      return (path === 'crm.deals.byParty' || path === 'crm.activities.byParty' || path === 'crm.salesOrders.list' || path === 'crm.contacts.attention' || path === 'crm.contacts.hygiene' || path === 'parties.timeline') && (id === STREAM_HINT_MANY_ID || options?.input?.partyId === id);
    }
    // A member's Global Home layout changed on another session/device (#4925): refresh only overview.homeLayout.get.
    case 'home_layout':
      return path === 'overview.homeLayout.get';
    // A member's pinned AppRail sub-apps changed on another session/device (#12196): refresh only navPrefs.get.
    case 'nav_prefs':
      return path === 'navPrefs.get';
    // A conversation or its messages, notes, drafts, attachments, or composing state changed (#8202, #9602):
    // refresh conversation lists (excluding user-triggered older-message search slices), counts, post counts,
    // YouTube comments panel, any cached deal timeline that already shows this conversation (or all on bulk sentinel),
    // and any open thread that changed, lists `id` in its related `others`, or may share
    // the same contact identity (skipping threads already known in cached lists to belong to another contact).
    case 'conversation':
    case 'conversation_message': {
      const options = query.queryKey[1] as { input?: { conversationId?: unknown; olderPage?: unknown } } | undefined;
      if (path === 'conversations.list') return options?.input?.olderPage === undefined;
      if (
        path === 'conversations.counts' ||
        path === 'conversations.inboxFacets' ||
        path === 'conversations.postCounts' ||
        path === 'conversations.youtubeComments' ||
        path === 'conversations.workloadDigest' ||
        path === 'crm.dyCskh.staleDealsList'
      ) {
        return true;
      }
      if (path === 'crm.dyCskh.hotLeads') {
        if (id === STREAM_HINT_MANY_ID) return true;
        const rowsKey = query.queryKey[2];
        if (typeof rowsKey !== 'string' || !rowsKey) return false;
        const prefix = `${id}:`;
        return rowsKey.split(',').some((entry) => entry.startsWith(prefix));
      }
      if (path === 'crm.deals.timeline') {
        if (id === STREAM_HINT_MANY_ID) return true;
        const cached = query.state.data as DealTimelineCacheData | undefined;
        return Boolean(
          Array.isArray(cached?.items) &&
            cached.items.some((item) => item?.source === 'conversation' && (item.conversationId === id || item.id === id)),
        );
      }
      if (path !== 'conversations.get') return false;
      if (id === STREAM_HINT_MANY_ID || options?.input?.conversationId === id) return true;
      const cached = query.state.data as ConversationDetailCacheData | undefined;
      if (cached?.others?.some((other) => other?.id === id)) return true;
      const openIdentityId = typeof cached?.conversation?.contact?.identityId === 'string' ? cached.conversation.contact.identityId : null;
      if (openIdentityId !== null) {
        if (knownConversationContacts?.has(id)) return knownConversationContacts.get(id) === openIdentityId;
        return true;
      }
      return false;
    }
    case 'messenger_channel':
      return path === 'messenger.channelList' || path === 'messenger.channelGet' || path === 'messenger.memberList';
    case 'messenger_message':
      return (
        path === 'messenger.channelList' ||
        path === 'messenger.channelGet' ||
        path === 'messenger.messageList' ||
        path === 'messenger.messageGet' ||
        path === 'messenger.attachmentList'
      );
  }
}

// Marks affected open conversation threads for one full reconciliation read when an in-place message update/delete,
// stored attachment, private-reply parent link (`conversation_message`), or bulk `STREAM_HINT_MANY_ID` arrives (#8202).
function prepareConversationHints(hints: readonly StreamHint[]): void {
  for (const hint of hints) {
    if (hint.type === 'conversation_message') {
      if (hint.id === STREAM_HINT_MANY_ID) markAllConversationsFullRefresh();
      else markConversationFullRefresh(hint.id);
    } else if (hint.type === 'conversation' && hint.id === STREAM_HINT_MANY_ID) {
      markAllConversationsFullRefresh();
    }
  }
}

export function invalidateHint(queryClient: QueryClient, hint: StreamHint): Promise<void> {
  prepareConversationHints([hint]);
  const knownContacts = collectKnownConversationContacts(queryClient, [hint]);
  return invalidateQueriesWithOptimisticGuard(queryClient, {
    predicate: (query) => hintMatches(hint, query, knownContacts),
  });
}

// Several hints at once: one pass over the cache and one re-fetch of what any of them makes stale.
export function invalidateHints(queryClient: QueryClient, hints: readonly StreamHint[]): Promise<void> {
  if (hints.length === 0) return Promise.resolve();
  prepareConversationHints(hints);
  const knownContacts = collectKnownConversationContacts(queryClient, hints);
  return invalidateQueriesWithOptimisticGuard(queryClient, {
    predicate: (query) => hints.some((hint) => hintMatches(hint, query, knownContacts)),
  });
}

// A burst of hints (a batch posting many entries sends one per entry) is refreshed once instead of once per hint (#8172). Hints wait in a set, so the same record twice counts once; they flush after QUIET_MS without a
// new hint, and never later than MAX_WAIT_MS after the first one, so a steady stream still refreshes. `flush()` sends what waits at once (a resync, an access change, the stream stopping): a hint is never dropped.
export const HINT_QUIET_MS = 400;
export const HINT_MAX_WAIT_MS = 1_500;

export interface HintBatcherDeps {
  flush: (hints: StreamHint[]) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  quietMs?: number;
  maxWaitMs?: number;
}

export interface HintBatcher {
  add: (hint: StreamHint) => void;
  flush: () => void;
}

export function createHintBatcher(deps: HintBatcherDeps): HintBatcher {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const quietMs = deps.quietMs ?? HINT_QUIET_MS;
  const maxWaitMs = deps.maxWaitMs ?? HINT_MAX_WAIT_MS;
  const waiting = new Map<string, StreamHint>();
  let quietTimer: unknown = null;
  let maxTimer: unknown = null;

  const flush = () => {
    if (quietTimer !== null) clearTimer(quietTimer);
    if (maxTimer !== null) clearTimer(maxTimer);
    quietTimer = null;
    maxTimer = null;
    if (waiting.size === 0) return;
    const hints = [...waiting.values()];
    waiting.clear();
    deps.flush(hints);
  };

  const add = (hint: StreamHint) => {
    waiting.set(`${hint.type}:${hint.id}`, hint);
    if (quietTimer !== null) clearTimer(quietTimer);
    quietTimer = setTimer(flush, quietMs);
    maxTimer ??= setTimer(flush, maxWaitMs);
  };

  return { add, flush };
}

const TYPES: ReadonlySet<string> = new Set(STREAM_HINT_TYPES);
const REASONS: ReadonlySet<string> = new Set(STREAM_CLOSE_REASONS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseHintEvent(data: string): StreamHint | null {
  try {
    const value = JSON.parse(data) as { type?: unknown; id?: unknown };
    if (typeof value.type !== 'string' || !TYPES.has(value.type) || typeof value.id !== 'string' || !UUID.test(value.id)) return null;
    return { type: value.type as StreamHint['type'], id: value.id };
  } catch {
    return null;
  }
}

export function parseCloseEvent(data: string): StreamCloseReason {
  try {
    const reason = (JSON.parse(data) as { reason?: unknown }).reason;
    return typeof reason === 'string' && REASONS.has(reason) ? (reason as StreamCloseReason) : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

// Reasons that mean this tab's access changed: the app re-checks it with a normal call (which signs out, leaves the
// org or asks for MFA) instead of reconnecting at once.
export function accessEnded(reason: StreamCloseReason): boolean {
  return reason === 'session' || reason === 'session_revoked_in_org' || reason === 'mfa' || reason === 'membership';
}

// What the stream client needs from EventSource.
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data?: string }) => void): void;
  close(): void;
  onerror: ((event: unknown) => void) | null;
}

export interface StreamClientDeps {
  // A one-time ticket (POST /api/stream/tickets). Throws { status } on refusal; 404 means streams are off.
  ticket: () => Promise<string>;
  open: (url: string) => EventSourceLike;
  hint: (hint: StreamHint) => void;
  // Refresh everything of the org: after a reconnect (hints may have been missed) or when the server says so.
  resync: () => void;
  // The server closed for an access reason (accessEnded).
  accessChanged: (reason: StreamCloseReason) => void;
  // true while hints flow, so the screens can stop polling.
  live: (live: boolean) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  now?: () => number;
  // 0 to 1; backoff delays are scaled into [50%, 100%] so tabs that lost a stream together do not return together.
  random?: () => number;
  clearTimer?: (handle: unknown) => void;
}

export const RECONNECT_MIN_MS = 1_000;
export const RECONNECT_MAX_MS = 60_000;
// After an access reason the app re-checks with a normal call first; the stream comes back later if access holds.
export const ACCESS_RETRY_MS = 60_000;
// A stream that stayed up this long resets the backoff; one that keeps ending sooner (whatever the reason) backs off.
export const STABLE_MS = 30_000;

// Connects, and reconnects with backoff, until the returned function stops it. EventSource's own reconnect would reuse
// the spent ticket, so every error closes it and a new ticket opens the next one.
export function startStreamClient(deps: StreamClientDeps): () => void {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let stopped = false;
  let source: EventSourceLike | null = null;
  let timer: unknown = null;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  let failures = 0;
  let connectedBefore = false;
  let readyAt: number | null = null;

  const drop = () => {
    source?.close();
    source = null;
    if (readyAt !== null && now() - readyAt >= STABLE_MS) failures = 0;
    readyAt = null;
    deps.live(false);
  };

  const retry = (ms: number) => {
    if (stopped) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      void connect();
    }, ms);
  };

  const backoff = () => {
    failures++;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(failures - 1, 10));
    retry(Math.round(delay * (0.5 + random() / 2)));
  };

  const connect = async () => {
    if (stopped) return;
    let ticket: string;
    try {
      ticket = await deps.ticket();
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      // Streams are off on this deployment: keep polling.
      if (status === 404) return;
      // Not signed in, not a member: the screens' own calls handle that; try again much later.
      if (status === 401 || status === 403) retry(ACCESS_RETRY_MS);
      else backoff();
      return;
    }
    if (stopped) return;
    const es = deps.open(apiUrl(`/api/stream?ticket=${encodeURIComponent(ticket)}`));
    source = es;
    es.addEventListener('ready', () => {
      if (source !== es) return;
      readyAt = now();
      deps.live(true);
      if (connectedBefore) deps.resync();
      connectedBefore = true;
    });
    es.addEventListener('invalidate', (event) => {
      if (source !== es) return;
      const hint = parseHintEvent(event.data ?? '');
      if (hint) deps.hint(hint);
    });
    es.addEventListener('resync', () => {
      if (source === es) deps.resync();
    });
    es.addEventListener('close', (event) => {
      if (source !== es) return;
      const reason = parseCloseEvent(event.data ?? '');
      drop();
      if (accessEnded(reason)) {
        deps.accessChanged(reason);
        retry(ACCESS_RETRY_MS);
      } else {
        // expired: the next ticket comes with a fresh token; unavailable and shutdown: another instance, or later.
        backoff();
      }
    });
    es.onerror = () => {
      if (source !== es) return;
      drop();
      backoff();
    };
  };

  void connect();
  return () => {
    stopped = true;
    if (timer !== null) clearTimer(timer);
    drop();
  };
}
