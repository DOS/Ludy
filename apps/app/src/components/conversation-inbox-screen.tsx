// SPDX-License-Identifier: AGPL-3.0-only
// The Inbox (CV3, #2306, plan docs/plan/conversations.md section 11): the three panes of the Hộp thư group of the Social app. Left: the conversations, with
// the New, Pending and Resolved tabs, a search, the filters (comments or private messages, channel, assignee), unread dots and "X is replying". Middle: the
// thread with its reply box, saved replies, the draft and the notes. Right: the contact panel. Comments and private messages are listed together, one
// unread mark for each; a private message is in the list only for those the database lets read it. The open thread, the tab and the filters live in the
// address, so a link (Home's, a notification's) opens the screen where it should.
// Layout (#3582, #7335, DESIGN.md 3.4 and 5.3): full-bleed edge-to-edge split pane from xl with search and filters integrated at the top of the left triage column
// and the reading pane (thread, then the contact panel, or beside it from 2xl) filling the height. Below xl it is a list and then the conversation full screen with a back control.
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from '../lib/toast.ts';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { CONVERSATION_BULK_MAX, CONVERSATION_INTENTS, CONVERSATION_SEARCH_DAYS, type ConversationBulkResolveAction, type ConversationBulkResult, type ConversationChannelFacet, type ConversationDetail, type ConversationInboxFacets, type ConversationStatus } from '@ludy/kernel-contract';
import { Link, useParams } from '@tanstack/react-router';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { ActiveFilterChips, FilterBar, type FilterChip } from '@ludy/ui/components/filter-bar';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { Switch } from '@ludy/ui/components/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { PaneError } from './conversation-states.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { MENU_JOB_NAME, type NavItem, type NavMessage } from '../lib/apps.ts';
import { getConfig } from '../lib/auth.ts';
import { menuIcon } from '../lib/menu-icons.ts';
import { inboxCountsInput, inboxListInput, type InboxSearch } from '../lib/conversation-inbox.ts';
import { conversationPollInterval } from '../lib/conversation-detail-incremental.ts';
import { sortByIntent } from '../lib/conversation-intent.ts';
import { INBOX_SPLIT_UP, useMediaQuery } from '../lib/media.ts';
import { isFocusLost, usePendingStatusTabFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { APP_SHELL_SCROLLER_SELECTOR, useScrollRoom } from '../lib/scroll-room.ts';
import { useSuppressVyDock } from '../lib/vy-floating-dock.ts';
import { withSearch } from '../lib/search.ts';
import { useStreamLive } from '../lib/stream-hook.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { ConversationListItem, ConversationThread, applyOptimisticConversationAssignee, applyOptimisticConversationStatus, conversationDetailQueryOptions, LoadOlderConversations, OfflineVerifyNotice, POLL_MS, rollbackOptimisticConversationAssignee, rollbackOptimisticConversationStatus, SearchOlderMessages, STATUSES, useConversationPages, useOlderSearch, useMe, useVerifyOnUnpause, verifySharedRefetch, type Member } from './conversation-inbox.tsx';
import { activeOrg, activeOrgEpoch, isSameOrgEpoch } from './conversation-drafts.tsx';
import { useIntentSuggestions } from './conversation-intent.tsx';
import { ContactPanel } from './conversation-contact-panel.tsx';
import { ChannelCornerBadge } from './conversation-avatar.tsx';
import { EmailAddressChip } from './conversation-email-address.tsx';
import { readCrmDrawerPreference, resolveCrmDrawerOpen, writeCrmDrawerPreference } from '../lib/inbox-crm-drawer.ts';

const SEARCH_PAUSE_MS = 300;
const INBOX_WIDE_2XL_UP = '(min-width: 96rem)';

// The member's own status: taking new conversations (told about a new one first) or away. It changes nothing about what they can read or answer.
export function AvailabilityControl({ paused = false, compact = false }: { paused?: boolean; compact?: boolean } = {}) {
  const t = useTranslations('conversations.inbox.availability');
  const { canWrite } = useMe();
  const [activated, setActivated] = useState(!paused);
  useEffect(() => {
    if (!paused) setActivated(true);
  }, [paused]);
  const current = useQuery({
    ...orpc.conversations.availability.queryOptions({ input: {} }),
    enabled: activated && !paused && canWrite,
    refetchOnWindowFocus: activated && !paused && canWrite,
    refetchOnReconnect: activated && !paused && canWrite,
  });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<unknown>(null);
  const switchId = useId();
  const hintId = useId();
  if (!canWrite || !current.data?.me) return null;
  const available = current.data.me.status === 'available';
  const hint = available ? t('availableHint') : t('awayHint');
  const change = async (next: boolean) => {
    if (busy) return;
    const org = activeOrg();
    const orgEpoch = activeOrgEpoch();
    setBusy(true);
    setFailed(null);
    try {
      await client.conversations.setAvailability({ status: next ? 'available' : 'away' });
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: orpc.conversations.availability.key() });
    } catch (error) {
      if (isSameOrgEpoch(org, orgEpoch)) setFailed(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn('flex flex-wrap items-center gap-2', compact && 'w-full')} data-testid="availability">
      <div className={cn('inline-flex items-center rounded-lg border border-border bg-muted/40', compact && 'flex w-full justify-between')}>
        <div className="inline-flex min-w-0 items-center gap-2 px-2.5 py-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Switch
                  id={switchId}
                  checked={available}
                  disabled={busy}
                  aria-busy={busy}
                  aria-describedby={hintId}
                  data-testid="availability-switch"
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  onCheckedChange={(next) => void change(next)}
                />
              }
            />
            <TooltipContent>{hint}</TooltipContent>
          </Tooltip>
          <label htmlFor={switchId} className="cursor-pointer truncate text-xs font-medium whitespace-nowrap text-foreground select-none">
            {t('switchLabel')}
          </label>
        </div>
        <span
          data-testid="availability-status"
          role="status"
          className={available ? 'sr-only' : 'shrink-0 border-l border-border px-2 text-xs whitespace-nowrap text-muted-foreground'}
        >
          {available ? t('available') : t('away')}
        </span>
      </div>
      <span id={hintId} className="sr-only">
        {hint}
      </span>
      {failed !== null && <ErrorText>{errorMessage(failed)}</ErrorText>}
    </div>
  );
}

// One empty state for both panes: centred in the pane, no box, what will appear and (for a list) nothing to press (DESIGN.md 5.3).
function PaneEmpty({ title, hint, icon, testId }: { title: string; hint?: string | undefined; icon?: 'inbox'; testId?: string }) {
  return (
    <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center" data-testid={testId}>
      {icon && (
        <div className="mb-1 flex size-11 items-center justify-center rounded-2xl border border-border bg-muted/40 text-muted-foreground">
          <NavIcon name={icon} className="size-5" />
        </div>
      )}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {hint && <p className="max-w-xs text-xs text-subtle-foreground">{hint}</p>}
    </div>
  );
}

// An Inbox with no channel to receive from is not "all clear" (#3638): it says so, offers the one action (connect a channel), and, where the server receives mail, the
// other way in: forward an email to the Inbox's own address.
export function NoChannelsEmpty({ slug, address, canConnect = true }: { slug: string; address: string | null; canConnect?: boolean }) {
  const t = useTranslations('conversations.inbox');
  return (
    <Empty className="min-h-64 flex-1 px-6 py-12" data-testid="inbox-no-channels">
      <div className="mb-1 flex size-12 items-center justify-center rounded-2xl border border-border bg-muted/40 text-muted-foreground">
        <NavIcon name="inbox" className="size-6" />
      </div>
      <EmptyHeader>
        <EmptyTitle className="text-base font-semibold text-foreground">{t('noChannels')}</EmptyTitle>
        <EmptyDescription className="max-w-sm text-sm text-muted-foreground">{t('noChannelsHint')}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="mt-2 w-full max-w-md items-center gap-4">
        {/* A viewer cannot connect a channel, so the button is for those who may answer; the others read the hint. */}
        {canConnect && (
          <Link to="/$slug/social/channels" params={{ slug }} className={cn(buttonVariants({ size: 'lg' }), 'px-6', TOUCH_BUTTON)} data-testid="inbox-connect-channel">
            {t('connectChannel')}
          </Link>
        )}
        <EmailAddressChip address={address} />
      </EmptyContent>
    </Empty>
  );
}

function findScrollAnchor(listEl: HTMLUListElement | null, viewportTop: number): { id: string; offset: number } | null {
  if (!listEl?.children || listEl.children.length === 0) return null;
  const rows = listEl.children;
  let lo = 0;
  let hi = rows.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = rows[mid] as HTMLElement;
    if (row.getBoundingClientRect().bottom > viewportTop + 1) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (found < 0) return null;
  const target = rows[found] as HTMLElement;
  const id = target.dataset?.conversationId ?? target.getAttribute?.('data-conversation-id');
  return id ? { id, offset: target.getBoundingClientRect().top - viewportTop } : null;
}

export type ListRestoreAction = 'none' | 'load_more' | 'restore_scroll';

export function shouldCaptureMultiPageRestore(args: {
  wasHidden: boolean;
  hideList: boolean;
  prevPageCount: number;
  hasTarget: boolean;
  hasAnchor: boolean;
  containerScrollTop: number;
  windowScrollY: number;
}): boolean {
  return (
    !args.wasHidden &&
    args.hideList &&
    args.prevPageCount > 1 &&
    !args.hasTarget &&
    (args.hasAnchor || args.containerScrollTop > 0 || args.windowScrollY > 0)
  );
}

export function nextListRestoreStep(args: {
  showList?: boolean;
  hideList: boolean;
  listRefetchFailed: boolean;
  loaded: boolean;
  itemIds: readonly string[];
  pageCount: number;
  hasMore: boolean;
  loadingMore: boolean;
  loadFailed: boolean;
  target: { anchorId: string | null; minPages: number } | null;
  wasHidden: boolean;
  savedScrollTop: number;
  hasRoomBelowAnchor?: boolean;
}): ListRestoreAction {
  if (args.showList === false || args.hideList || args.listRefetchFailed || !args.loaded) return 'none';
  if (args.target) {
    const foundAnchor = args.target.anchorId !== null && args.itemIds.includes(args.target.anchorId);
    const hasRoom = foundAnchor && (args.hasRoomBelowAnchor ?? true);
    const reachedMinPages = args.pageCount >= args.target.minPages;
    if ((!foundAnchor || !hasRoom) && !reachedMinPages) {
      if (args.loadFailed || !args.hasMore) return 'restore_scroll';
      return args.loadingMore ? 'none' : 'load_more';
    }
    return 'restore_scroll';
  }
  if (args.wasHidden && args.itemIds.length > 0 && args.savedScrollTop > 0) {
    return 'restore_scroll';
  }
  return 'none';
}

export function shouldCancelRestoreOnUserScroll(args: {
  hideList: boolean;
  showList: boolean;
  loaded: boolean;
  programmaticScroll: boolean;
}): boolean {
  return !args.hideList && args.showList && args.loaded && !args.programmaticScroll;
}

export function initialDeepLinkRestoreTarget(
  pageCount: number,
  conversationId: string | undefined,
  items: readonly { id: string }[],
): { anchorId: string | null; anchorOffset: number; minPages: number } | null {
  if (pageCount <= 1 || !conversationId || !items.some((c) => c.id === conversationId)) return null;
  return { anchorId: conversationId, anchorOffset: 0, minPages: pageCount };
}

export function shouldClearDeferredInitialOpen(args: {
  covered: boolean;
  activated: boolean;
  deferredInitialOpen: boolean;
  openId: string | null;
  listReady: boolean;
  showReading: boolean;
}): boolean {
  return (
    !args.covered &&
    args.activated &&
    args.deferredInitialOpen &&
    ((args.showReading && args.openId !== null) || (args.listReady && args.openId === null))
  );
}

export const BULK_UNASSIGNED_VALUE = '__unassigned__';

export function selectVisibleIds(
  current: ReadonlySet<string>,
  visible: readonly { id: string }[],
  max: number = CONVERSATION_BULK_MAX,
): Set<string> {
  const next = new Set(current);
  for (const item of visible) {
    if (next.size >= max) break;
    next.add(item.id);
  }
  return next;
}

export function toggleSelectedId(
  current: ReadonlySet<string>,
  id: string,
  max: number = CONVERSATION_BULK_MAX,
): Set<string> {
  const next = new Set(current);
  if (next.has(id)) {
    next.delete(id);
    return next;
  }
  if (next.size >= max) return new Set(current);
  next.add(id);
  return next;
}

export function parseBulkAssignTarget(value: string): string | null | undefined {
  if (value === '') return undefined;
  return value === BULK_UNASSIGNED_VALUE ? null : value;
}

function isElementBlockingShortcuts(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  let current: unknown = node;
  let depth = 0;
  while (current && typeof current === 'object' && depth < 12) {
    const el = current as {
      tagName?: string;
      isContentEditable?: boolean;
      getAttribute?: (name: string) => string | null;
      parentNode?: unknown;
      closest?: (selector: string) => unknown;
    };
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable === true) return true;
    const ce = el.getAttribute?.('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
    const role = el.getAttribute?.('role');
    if (role === 'dialog' || role === 'alertdialog' || role === 'menu' || role === 'listbox') return true;
    if (el.getAttribute?.('data-slot') === 'popover-content') return true;
    if (depth === 0 && typeof el.closest === 'function') {
      if (
        el.closest(
          'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]',
        ) !== null
      ) {
        return true;
      }
    }
    current = el.parentNode;
    depth += 1;
  }
  return false;
}

export function isShortcutEditableTarget(target: EventTarget | null, activeElement?: unknown): boolean {
  return isElementBlockingShortcuts(target) || isElementBlockingShortcuts(activeElement);
}

export function hasBlockingShortcutOverlay(doc: Pick<Document, 'body' | 'querySelector'> | null | undefined): boolean {
  if (!doc) return false;
  const query = (sel: string) => doc.body?.querySelector?.(sel) ?? doc.querySelector?.(sel) ?? null;
  return query('[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], [data-slot="popover-content"]') !== null;
}

export type InboxShortcutAction =
  | { type: 'open'; conversationId: string }
  | { type: 'resolve'; conversationId: string }
  | { type: 'composer'; mode: 'note' | 'reply' };

export function resolveInboxShortcut(args: {
  key: string;
  metaKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  covered: boolean;
  activated: boolean;
  editable: boolean;
  hasBlockingOverlay: boolean;
  canWrite: boolean;
  itemIds: readonly string[];
  openId: string | null;
  activeCanResolve: boolean;
  readingVisible?: boolean | undefined;
}): InboxShortcutAction | null {
  if (
    args.covered ||
    !args.activated ||
    args.editable ||
    args.hasBlockingOverlay ||
    args.isComposing ||
    args.keyCode === 229 ||
    args.metaKey ||
    args.ctrlKey ||
    args.altKey ||
    args.shiftKey
  ) {
    return null;
  }
  const key = args.key.toLowerCase();
  if (key === 'j') {
    if (args.itemIds.length === 0) return null;
    if (!args.openId) return { type: 'open', conversationId: args.itemIds[0]! };
    const idx = args.itemIds.indexOf(args.openId);
    if (idx < 0) return { type: 'open', conversationId: args.itemIds[0]! };
    if (idx + 1 < args.itemIds.length) return { type: 'open', conversationId: args.itemIds[idx + 1]! };
    return null;
  }
  if (key === 'k') {
    if (args.itemIds.length === 0) return null;
    if (!args.openId) return { type: 'open', conversationId: args.itemIds[0]! };
    const idx = args.itemIds.indexOf(args.openId);
    if (idx < 0) return { type: 'open', conversationId: args.itemIds[0]! };
    if (idx > 0) return { type: 'open', conversationId: args.itemIds[idx - 1]! };
    return null;
  }
  if (key === 'e') {
    if (!args.canWrite || !args.openId || !args.activeCanResolve) return null;
    return { type: 'resolve', conversationId: args.openId };
  }
  if (key === 'n') {
    if (!args.canWrite || !args.openId || args.readingVisible === false) return null;
    return { type: 'composer', mode: 'note' };
  }
  if (key === 'r') {
    if (!args.canWrite || !args.openId || args.readingVisible === false) return null;
    return { type: 'composer', mode: 'reply' };
  }
  return null;
}

type BulkFeedback = {
  kind: 'resolve' | 'reopen' | 'assign';
  done: number;
  skipped: number;
};

function InboxBulkActionBar({
  status,
  selectedCount,
  members,
  assignTarget,
  onAssignTargetChange,
  busy,
  pendingAction,
  onResolve,
  onReopen,
  onAssign,
  onClear,
}: {
  status: ConversationStatus;
  selectedCount: number;
  members: readonly Member[];
  assignTarget: string;
  onAssignTargetChange: (value: string) => void;
  busy: boolean;
  pendingAction: 'resolve' | 'reopen' | 'assign' | null;
  onResolve: () => void;
  onReopen: () => void;
  onAssign: () => void;
  onClear: () => void;
}) {
  const ti = useTranslations('conversations.inbox');
  const barRef = useRef<HTMLDivElement>(null);
  useScrollRoom(barRef, 'bottom');
  useSuppressVyDock(true);
  return (
    <StickyActionBar
      ref={barRef}
      placement="sticky"
      className="ludy-bar-enter gap-2 border-border/70 px-3 py-2"
      data-testid="inbox-bulk-bar"
      status={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span className="font-medium text-foreground">{ti('bulk.selectedCount', { count: selectedCount })}</span>
          {selectedCount >= CONVERSATION_BULK_MAX && (
            <span className="text-muted-foreground">{ti('bulk.capHint', { max: String(CONVERSATION_BULK_MAX) })}</span>
          )}
        </div>
      }
      actions={
        <>
          {status !== 'resolved' && (
            <Button
              type="button"
              size="sm"
              className={TOUCH_BUTTON}
              loading={pendingAction === 'resolve'}
              disabled={busy}
              data-testid="inbox-bulk-resolve"
              onClick={onResolve}
            >
              {ti('bulk.resolve')}
            </Button>
          )}
          {status === 'resolved' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              loading={pendingAction === 'reopen'}
              disabled={busy}
              data-testid="inbox-bulk-reopen"
              onClick={onReopen}
            >
              {ti('bulk.reopen')}
            </Button>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <NativeSelect
              size="sm"
              className="max-w-44 rounded-md text-xs md:h-8"
              aria-label={ti('bulk.assignLabel')}
              value={assignTarget}
              disabled={busy}
              data-testid="inbox-bulk-assign"
              onChange={(e) => onAssignTargetChange(e.target.value)}
            >
              <option value="">{ti('bulk.assignPlaceholder')}</option>
              <option value={BULK_UNASSIGNED_VALUE}>{ti('bulk.unassigned')}</option>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.displayName ?? m.email}
                </option>
              ))}
            </NativeSelect>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              loading={pendingAction === 'assign'}
              disabled={busy || assignTarget === ''}
              data-testid="inbox-bulk-assign-apply"
              onClick={onAssign}
            >
              {ti('bulk.applyAssign')}
            </Button>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={TOUCH_BUTTON}
            disabled={busy}
            data-testid="inbox-bulk-clear"
            onClick={onClear}
          >
            {ti('bulk.clear')}
          </Button>
        </>
      }
    />
  );
}

function InboxFacetRail({
  slug,
  status,
  search,
  facets,
  facetsLoaded,
  facetsError,
  onRetryFacets,
  showCounts,
  canWrite,
  onChange,
  crmNavItems,
  settingsOpen = false,
  onOpenSettings,
  settingsTriggerRef,
}: {
  slug: string;
  status: ConversationStatus;
  search: InboxSearch;
  facets: ConversationInboxFacets | undefined;
  facetsLoaded: boolean;
  facetsError: boolean;
  onRetryFacets: () => void;
  showCounts: boolean;
  canWrite: boolean;
  onChange: (next: { [K in keyof InboxSearch]?: InboxSearch[K] | undefined }) => void;
  crmNavItems?: readonly NavItem[] | undefined;
  settingsOpen?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
  settingsTriggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const ti = useTranslations('conversations.inbox');
  const tNav = useTranslations('nav');
  const statusListRef = useRef<HTMLDivElement>(null);
  const [crmNavOpen, setCrmNavOpen] = useState(false);
  const showCrmSwitcher = Boolean(crmNavItems && crmNavItems.length > 1);
  const byAssignee = facets?.byAssignee;
  const byStatus = facets?.byStatus;
  const viewAllTotal = typeof byStatus?.[status] === 'number' ? byStatus[status] : undefined;
  const channels: readonly ConversationChannelFacet[] = Array.isArray(facets?.byChannel) ? facets.byChannel : [];

  const rowClass = (active: boolean) =>
    cn(
      'flex w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none',
      TOUCH_BUTTON,
      active
        ? 'bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
        : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground',
    );

  const countPill = (value: number | undefined, testId?: string) =>
    showCounts && typeof value === 'number' ? (
      <span
        data-testid={testId}
        className="shrink-0 text-xs text-muted-foreground tabular-nums"
      >
        {value}
      </span>
    ) : null;

  return (
    <aside
      aria-label={ti('facets.label')}
      data-testid="inbox-facets"
      className="ludy-pane flex min-h-0 min-w-0 flex-col overflow-hidden bg-card xl:rounded-2xl xl:border xl:border-border/70 xl:shadow-xs"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2.5 py-2" data-testid="inbox-facets-header">
        <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
          {ti('pageTitle')}
        </h1>
        {showCrmSwitcher && crmNavItems && (
          <Popover open={crmNavOpen} onOpenChange={setCrmNavOpen}>
            <PopoverTrigger
              data-testid="crm-inbox-switcher"
              aria-label={ti('crmNavLabel')}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                />
              }
            >
              <span>CRM</span>
              <NavIcon name="expand" className="size-3.5 shrink-0" />
            </PopoverTrigger>
            <PopoverContent side="bottom" align="start" sideOffset={4} className="w-48 p-1.5">
              <nav
                aria-label={ti('crmNavLabel')}
                data-testid="crm-inbox-top-nav"
                className="flex flex-col gap-0.5"
              >
                {crmNavItems.map((item) => {
                  const isCurrent = item.to === '/$slug/social/inbox';
                  const navKey = (MENU_JOB_NAME[item.label] ?? item.label) as NavMessage;
                  const label = isCurrent ? ti('pageTitle') : tNav(navKey);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      params={{ slug }}
                      {...(isCurrent ? { 'aria-current': 'page' as const } : {})}
                      data-testid={`crm-inbox-nav-${item.label}`}
                      onClick={() => setCrmNavOpen(false)}
                      className={cn(
                        'flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        isCurrent
                          ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground dark:hover:bg-foreground/15 dark:hover:text-foreground'
                          : 'text-muted-foreground hover:bg-muted/70 hover:text-foreground',
                      )}
                    >
                      <NavIcon name={menuIcon(item.label)} className="size-3.5 shrink-0" />
                      <span className="truncate">{label}</span>
                    </Link>
                  );
                })}
              </nav>
            </PopoverContent>
          </Popover>
        )}
      </div>
      <div className="scroll-fade-y flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-2.5">
        <div className="space-y-1">
          <p className="px-2.5 text-xs font-semibold text-muted-foreground">
            {ti('facets.views')}
          </p>
          <nav aria-label={ti('facets.views')} className="space-y-0.5">
            <button
              type="button"
              data-testid="inbox-facet-view-all"
              aria-pressed={!search.assignee}
              className={rowClass(!search.assignee)}
              onClick={() => onChange({ assignee: undefined })}
            >
              <span className="truncate">{ti('facets.viewAll')}</span>
              {countPill(viewAllTotal, 'inbox-facet-view-all-count')}
            </button>
            <button
              type="button"
              data-testid="inbox-facet-view-me"
              aria-pressed={search.assignee === 'me'}
              className={rowClass(search.assignee === 'me')}
              onClick={() => onChange({ assignee: 'me' })}
            >
              <span className="truncate">{ti('facets.viewMe')}</span>
              {countPill(byAssignee?.me, 'inbox-facet-view-me-count')}
            </button>
            <button
              type="button"
              data-testid="inbox-facet-view-unassigned"
              aria-pressed={search.assignee === 'none'}
              className={rowClass(search.assignee === 'none')}
              onClick={() => onChange({ assignee: 'none' })}
            >
              <span className="truncate">{ti('facets.viewUnassigned')}</span>
              {countPill(byAssignee?.unassigned, 'inbox-facet-view-unassigned-count')}
            </button>
          </nav>
        </div>

        <div className="space-y-1">
          <p className="px-2.5 text-xs font-semibold text-muted-foreground">
            {ti('facets.statuses')}
          </p>
          <div ref={statusListRef} role="tablist" aria-label={ti('facets.statuses')} aria-orientation="vertical" className="space-y-0.5">
            {STATUSES.map((s, idx) => {
              const labelKey =
                s === 'new' ? 'facets.statusNew' : s === 'pending' ? 'facets.statusPending' : 'facets.statusResolved';
              const value = byStatus?.[s];
              return (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={status === s}
                  tabIndex={status === s ? 0 : -1}
                  data-testid={`conversation-tab-${s}`}
                  className={rowClass(status === s)}
                  onClick={() => onChange({ status: s === 'new' ? undefined : s })}
                  onKeyDown={(e) => {
                    let nextIdx: number | null = null;
                    if (e.key === 'ArrowDown') nextIdx = (idx + 1) % STATUSES.length;
                    else if (e.key === 'ArrowUp') nextIdx = (idx - 1 + STATUSES.length) % STATUSES.length;
                    else if (e.key === 'Home') nextIdx = 0;
                    else if (e.key === 'End') nextIdx = STATUSES.length - 1;
                    if (nextIdx === null) return;
                    e.preventDefault();
                    const nextStatus = STATUSES[nextIdx]!;
                    onChange({ status: nextStatus === 'new' ? undefined : nextStatus });
                    statusListRef.current?.querySelector<HTMLElement>(`[data-testid="conversation-tab-${nextStatus}"]`)?.focus();
                  }}
                >
                  <span className="truncate">{ti(labelKey)}</span>
                  {countPill(value, `inbox-facet-status-${s}-count`)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1">
          <p className="px-2.5 text-xs font-semibold text-muted-foreground">
            {ti('facets.channels')}
          </p>
          <nav aria-label={ti('facets.channels')} className="space-y-0.5">
            <button
              type="button"
              data-testid="inbox-facet-channel-all"
              aria-pressed={!search.channel}
              className={rowClass(!search.channel)}
              onClick={() => onChange({ channel: undefined })}
            >
              <span className="truncate">{ti('facets.channelAll')}</span>
            </button>
            {channels.map((ch) => {
              const active = search.channel === ch.connectionId;
              const unread = typeof ch.unreadCount === 'number' ? ch.unreadCount : 0;
              const open = typeof ch.openCount === 'number' ? ch.openCount : 0;
              return (
                <button
                  key={ch.connectionId}
                  type="button"
                  data-testid={`inbox-facet-channel-${ch.connectionId}`}
                  aria-pressed={active}
                  className={rowClass(active)}
                  onClick={() => onChange({ channel: active ? undefined : ch.connectionId })}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <ChannelCornerBadge provider={ch.provider} className="size-4" />
                    <span className="truncate">{ch.displayName}</span>
                  </span>
                  {showCounts && (unread > 0 || open > 0) && (
                    <span className="flex shrink-0 items-center gap-1 tabular-nums">
                      {unread > 0 ? (
                        <span
                          data-testid={`inbox-facet-channel-${ch.connectionId}-unread`}
                          aria-label={ti('facets.unreadBadge', { count: String(unread) })}
                          className="inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-xs leading-none font-semibold text-primary-foreground"
                        >
                          {unread}
                        </span>
                      ) : (
                        <span
                          data-testid={`inbox-facet-channel-${ch.connectionId}-open`}
                          aria-label={ti('facets.openBadge', { count: String(open) })}
                          className="text-xs text-muted-foreground"
                        >
                          {open}
                        </span>
                      )}
                    </span>
                  )}
                </button>
              );
            })}
            {channels.length === 0 && facetsError && (
              <button
                type="button"
                data-testid="inbox-facets-retry"
                className={cn(
                  'mt-1 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                  TOUCH_BUTTON,
                )}
                onClick={onRetryFacets}
              >
                <span className="truncate">{ti('retry')}</span>
              </button>
            )}
            {channels.length === 0 && facetsLoaded && !facetsError && canWrite && (
              <Link
                to="/$slug/social/channels"
                params={{ slug }}
                data-testid="inbox-facets-connect-channel"
                className={cn(
                  'mt-1 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-muted/70',
                  TOUCH_BUTTON,
                )}
              >
                <NavIcon name="add" className="size-3.5" />
                <span className="truncate">{ti('connectChannel')}</span>
              </Link>
            )}
          </nav>
        </div>
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 border-t border-border/60 p-2.5" data-testid="inbox-facets-footer">
        <AvailabilityControl paused={settingsOpen} compact />
        {onOpenSettings && (
          <Button
            ref={settingsTriggerRef}
            type="button"
            variant="ghost"
            size="sm"
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            onClick={onOpenSettings}
            className="h-8 w-full justify-start gap-2 rounded-lg px-2.5 text-xs text-muted-foreground hover:bg-muted/70 hover:text-foreground"
            data-testid="inbox-settings-trigger"
          >
            <NavIcon name="settings" className="size-3.5 shrink-0" />
            <span className="truncate">{ti('settingsTrigger')}</span>
          </Button>
        )}
      </div>
    </aside>
  );
}

export function InboxScreen({
  search,
  onSearch,
  covered = false,
  crmNavItems,
  settingsOpen = false,
  onOpenSettings,
  settingsTriggerRef,
}: {
  search: InboxSearch;
  onSearch: (next: InboxSearch) => void;
  covered?: boolean;
  crmNavItems?: readonly NavItem[] | undefined;
  settingsOpen?: boolean | undefined;
  onOpenSettings?: (() => void) | undefined;
  settingsTriggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const t = useTranslations('conversations');
  const ti = useTranslations('conversations.inbox');
  const tn = useTranslations('conversations.intent');
  const status = search.status ?? 'new';
  // Defer initial inbox list, counts, channels, and thread auto-open when arriving straight on ?settings=true; once loaded, keep panes mounted (so any typed reply stays intact) and pause polling while covered.
  const [activated, setActivated] = useState(!covered);
  useEffect(() => {
    if (!covered) setActivated(true);
  }, [covered]);
  const split = useMediaQuery(INBOX_SPLIT_UP);
  const wide2xl = useMediaQuery(INBOX_WIDE_2XL_UP);
  const [crmDrawerPref, setCrmDrawerPref] = useState<boolean | null>(() => readCrmDrawerPreference());
  const crmDrawerOpen = resolveCrmDrawerOpen(crmDrawerPref, wide2xl);
  const crmDrawerId = useId();
  const toggleCrmDrawer = () => {
    const next = !crmDrawerOpen;
    setCrmDrawerPref(next);
    writeCrmDrawerPreference(next);
  };
  const workspaceRef = useRef<HTMLDivElement>(null);
  // The Inbox's own channel filter lists the messaging-only channels too (WhatsApp never publishes, so every other list leaves it out).
  const channels = useQuery({ ...orpc.channels.list.queryOptions({ input: { includeMessaging: true } }), enabled: activated && !covered });
  // Optional org-level overdue-reply highlight threshold (#12124, Wave D4; works 100% with AI off).
  const routingSettings = useQuery({
    ...orpc.conversations.routingSettings.queryOptions({ input: {} }),
    enabled: activated && !covered,
    staleTime: 60_000,
  });
  const overdueReplyMinutes = routingSettings.data?.overdueReplyMinutes ?? null;
  const [overdueNowMs, setOverdueNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (overdueReplyMinutes === null || covered) return;
    setOverdueNowMs(Date.now());
    const id = window.setInterval(() => setOverdueNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [overdueReplyMinutes, covered]);
  const streamLive = useStreamLive();
  const countsActive = activated && !covered && !split;
  const facetsActive = activated && !covered && split;
  const refetchCountsRef = useRef<(() => Promise<unknown>) | null>(null);
  const refetchFacetsRef = useRef<(() => Promise<unknown>) | null>(null);
  const pageVisible = useDocumentVisible(() => {
    if (!streamLive) {
      if (facetsActive) void refetchFacetsRef.current?.();
      else if (countsActive) void refetchCountsRef.current?.();
    }
  });
  const list = useConversationPages(inboxListInput(search), { enabled: activated, paused: covered });
  const older = useOlderSearch(inboxListInput(search), activated && !covered);
  const countsOptions = orpc.conversations.counts.queryOptions({ input: inboxCountsInput(search) });
  const counts = useQuery({
    ...countsOptions,
    enabled: countsActive,
    refetchInterval: conversationPollInterval({ active: countsActive, streamLive, pageVisible, intervalMs: POLL_MS }),
    refetchOnWindowFocus: countsActive,
    refetchOnReconnect: countsActive,
  });
  refetchCountsRef.current = () => counts.refetch({ cancelRefetch: false });
  const verifyingCounts = useVerifyOnUnpause(
    !countsActive,
    (cancelExisting) => verifySharedRefetch(countsOptions.queryKey, () => counts.refetch({ cancelRefetch: false }), cancelExisting),
    activated && !split,
    false,
    countsOptions.queryKey,
    undefined,
    counts.data !== undefined,
  );
  const { slug } = useParams({ strict: false }) as { slug: string };
  const facetsPlaceholderOrgRef = useRef<string>(slug);
  const facetsOptions = orpc.conversations.inboxFacets.queryOptions({ input: { ...inboxCountsInput(search), status } });
  const facets = useQuery({
    ...facetsOptions,
    enabled: facetsActive,
    placeholderData: (previousData) => (facetsPlaceholderOrgRef.current === slug ? previousData : undefined),
    refetchInterval: conversationPollInterval({ active: facetsActive, streamLive, pageVisible, intervalMs: POLL_MS }),
    refetchOnWindowFocus: facetsActive,
    refetchOnReconnect: facetsActive,
  });
  facetsPlaceholderOrgRef.current = slug;
  refetchFacetsRef.current = () => facets.refetch({ cancelRefetch: false });
  const verifyingFacets = useVerifyOnUnpause(
    !facetsActive,
    (cancelExisting) => verifySharedRefetch(facetsOptions.queryKey, () => facets.refetch({ cancelRefetch: false }), cancelExisting),
    activated && split,
    false,
    facetsOptions.queryKey,
    undefined,
    facets.data !== undefined,
  );
  const { userId, members, canWrite, canWriteDirect } = useMe();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [composerSignal, setComposerSignal] = useState<{ conversationId: string; mode: 'note' | 'reply'; seq: number } | null>(null);
  const [assignTarget, setAssignTarget] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState<BulkFeedback | null>(null);
  const [bulkError, setBulkError] = useState<unknown>(null);
  const systemAiOn = getConfig().aiEnabled === true;
  // The AI coworker's suggested intents for the top of the New list (a read, never stored); the list may be ordered by them, a sort of the page only.
  // The threads the older messages of a search matched are added after the search's own list, each once.
  const loaded = useMemo(() => {
    if (older.items.length === 0) return list.items;
    const seen = new Set(list.items.map((c) => c.id));
    return [...list.items, ...older.items.filter((c) => !seen.has(c.id) && seen.add(c.id))];
  }, [list.items, older.items]);
  const listHasError = Boolean(list.error) && !list.loadFailed;
  const listRefetchFailed = !list.verifying && listHasError;
  const listReady = activated && list.loaded && !listRefetchFailed;
  const { suggested, ai } = useIntentSuggestions(loaded, canWrite && systemAiOn && status === 'new' && !covered && listReady, canWrite && systemAiOn && activated && !covered);
  const items = search.order === 'intent' && status === 'new' ? sortByIntent(loaded, suggested) : loaded;
  // Opening ?settings=true (with or without ?c=) defers opening/mounting a thread until settings close; verify that first revealed thread and list on mount even if cached earlier.
  // Once loaded, opening/closing Settings keeps already-loaded panes visible while background revalidation runs silently (#13420).
  const [deferredInitialOpen, setDeferredInitialOpen] = useState(covered);
  const [initialListVerifyPending, setInitialListVerifyPending] = useState(covered);
  const [initialCountsVerifyPending, setInitialCountsVerifyPending] = useState(covered);
  const [initialFacetsVerifyPending, setInitialFacetsVerifyPending] = useState(covered);
  if (initialListVerifyPending && activated && !covered && !list.isPending && !list.verifying) {
    setInitialListVerifyPending(false);
  }
  if (initialCountsVerifyPending && countsActive && !verifyingCounts && !counts.isPending) {
    setInitialCountsVerifyPending(false);
  }
  if (initialFacetsVerifyPending && facetsActive && !verifyingFacets && !facets.isPending) {
    setInitialFacetsVerifyPending(false);
  }
  const hideList = !activated || (!listRefetchFailed && (initialListVerifyPending || (list.verifying && listHasError)));
  const showListContent = activated && !hideList && !listRefetchFailed && list.hasData;
  const showListSkeleton = !listRefetchFailed && (list.isPending || hideList);
  const listPausedOrHidden = covered || hideList || list.verifying;
  // The thread shown: wait until Inbox activates (drawer closed) even when ?c=...&settings=true is deep-linked directly, so thread detail and tasks do not fetch behind the drawer.
  const openId = activated ? (search.c ?? (showListContent ? items[0]?.id : undefined) ?? null) : null;
  // From xl the list and the conversation sit side by side; below it one shows at a time (the screen renders one layout, not both with one hidden, so
  // the thread behind the list is not mounted and does not mark itself read): the list, or the conversation after a tap or a link that names one.
  const [reading, setReading] = useState(search.c !== undefined);
  // The thread the screen itself opened for good (below): it is not "opened" by the reader, so the list stays first on a phone.
  const autoOpened = useRef<string | null>(null);
  // The conversation the reader opened: it stays mounted while the list is shown again below xl, so a reply being typed is not lost on "back".
  const [readerOpened, setReaderOpened] = useState<string | null>(search.c ?? null);
  useEffect(() => {
    if (search.c && search.c !== autoOpened.current) {
      setReading(true);
      setReaderOpened(search.c);
    }
  }, [search.c]);
  const showList = split || !reading || !openId;
  const showReading = split || (openId !== null && (reading || readerOpened === openId));
  useEffect(() => {
    if (shouldClearDeferredInitialOpen({ covered, activated, deferredInitialOpen, openId, listReady, showReading })) {
      setDeferredInitialOpen(false);
    }
  }, [covered, activated, deferredInitialOpen, openId, listReady, showReading]);
  const readingVisible = split || reading;
  const listRef = useRef<HTMLElement>(null);
  const readingRef = useRef<HTMLElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listUlRef = useRef<HTMLUListElement>(null);
  const listScrollTopRef = useRef(0);
  const windowScrollYRef = useRef(0);
  const lastVisibleAnchorRef = useRef<{ id: string; offset: number } | null>(null);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastVisiblePageCountRef = useRef(list.pageCount);
  const programmaticScrollRef = useRef(false);
  const restoreTargetRef = useRef<{ anchorId: string | null; anchorOffset: number; minPages: number } | null>(
    initialDeepLinkRestoreTarget(list.pageCount, search.c, list.items),
  );
  const getShellScroller = (): HTMLElement | null => {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    const el = document.querySelector<HTMLElement>(APP_SHELL_SCROLLER_SELECTOR);
    if (!el) return null;
    const overflowY =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(el).overflowY
        : '';
    return overflowY === 'auto' || overflowY === 'scroll' ? el : null;
  };
  const captureAnchorNow = () => {
    if (listPausedOrHidden) return;
    const container = listScrollRef.current;
    const isContainerScroll = container !== null && container.scrollHeight > container.clientHeight;
    const pageScroller = isContainerScroll ? null : getShellScroller();
    const scrollPos = isContainerScroll
      ? container.scrollTop
      : pageScroller
        ? pageScroller.scrollTop
        : typeof window !== 'undefined'
          ? (window.scrollY ?? 0)
          : 0;
    if (isContainerScroll) listScrollTopRef.current = scrollPos;
    else if (pageScroller || typeof window !== 'undefined') windowScrollYRef.current = scrollPos;
    if (scrollPos <= 0) {
      lastVisibleAnchorRef.current = null;
      return;
    }
    const viewportTop =
      isContainerScroll && container
        ? container.getBoundingClientRect().top
        : pageScroller
          ? pageScroller.getBoundingClientRect().top
          : 0;
    lastVisibleAnchorRef.current = findScrollAnchor(listUlRef.current, viewportTop);
  };
  const scheduleScrollCapture = (containerTop?: number) => {
    if (listPausedOrHidden) return;
    if (shouldCancelRestoreOnUserScroll({ hideList: listPausedOrHidden, showList, loaded: list.loaded, programmaticScroll: programmaticScrollRef.current })) {
      restoreTargetRef.current = null;
    }
    // Invalidate any prior row anchor as soon as the user scrolls so opening Settings before the 80ms debounce fires
    // falls back to the latest numeric scroll offset instead of reverting to an older row.
    lastVisibleAnchorRef.current = null;
    if (containerTop !== undefined) {
      listScrollTopRef.current = containerTop;
    } else {
      const pageScroller = getShellScroller();
      if (pageScroller) windowScrollYRef.current = pageScroller.scrollTop;
      else if (typeof window !== 'undefined') windowScrollYRef.current = window.scrollY;
    }
    if (anchorTimerRef.current !== null) clearTimeout(anchorTimerRef.current);
    anchorTimerRef.current = setTimeout(() => {
      anchorTimerRef.current = null;
      captureAnchorNow();
    }, 80);
  };
  useEffect(() => {
    if (listPausedOrHidden || !showList || typeof window === 'undefined') return;
    const onPageScroll = () => scheduleScrollCapture();
    window.addEventListener('scroll', onPageScroll, { passive: true });
    const shellEl =
      typeof document !== 'undefined' && typeof document.querySelector === 'function'
        ? document.querySelector<HTMLElement>(APP_SHELL_SCROLLER_SELECTOR)
        : null;
    shellEl?.addEventListener('scroll', onPageScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onPageScroll);
      shellEl?.removeEventListener('scroll', onPageScroll);
      if (anchorTimerRef.current !== null) {
        clearTimeout(anchorTimerRef.current);
        anchorTimerRef.current = null;
      }
    };
  }, [listPausedOrHidden, showList]); // eslint-disable-line react-hooks/exhaustive-deps
  if (showList && !listPausedOrHidden && !listRefetchFailed && list.loaded) {
    lastVisiblePageCountRef.current = list.pageCount;
  }
  const wasListHiddenRef = useRef(hideList);
  const wasListPausedOrHiddenRef = useRef(covered || hideList);
  if (
    shouldCaptureMultiPageRestore({
      wasHidden: wasListPausedOrHiddenRef.current,
      hideList: covered || hideList,
      prevPageCount: lastVisiblePageCountRef.current,
      hasTarget: restoreTargetRef.current !== null,
      hasAnchor: lastVisibleAnchorRef.current !== null,
      containerScrollTop: listScrollTopRef.current,
      windowScrollY: windowScrollYRef.current,
    })
  ) {
    restoreTargetRef.current = {
      anchorId: lastVisibleAnchorRef.current?.id ?? null,
      anchorOffset: lastVisibleAnchorRef.current?.offset ?? 0,
      minPages: lastVisiblePageCountRef.current,
    };
  }
  useEffect(() => {
    if (hideList) wasListHiddenRef.current = true;
    if (covered || hideList) wasListPausedOrHiddenRef.current = true;
    // On mobile (< xl) while viewing a conversation (?c=...&settings=true or navigating back from settings), keep restoreTargetRef
    // and wasListHiddenRef intact until the list section mounts visibly (`showList && listUlRef.current`) so room-below-anchor
    // measurements and loadMore / scroll restoration run against the real list DOM rather than firing or clearing against null.
    if (!showList || (items.length > 0 && !listUlRef.current)) return;
    const container = listScrollRef.current;
    const isContainerScroll = container !== null && container.scrollHeight > container.clientHeight;
    const pageScroller = isContainerScroll ? null : getShellScroller();
    const target = restoreTargetRef.current;
    let hasRoomBelowAnchor = true;
    if (!listPausedOrHidden && !listRefetchFailed && list.loaded && target?.anchorId && listUlRef.current) {
      const ul = listUlRef.current;
      let anchorEl: HTMLElement | null = null;
      for (const child of ul.children ?? []) {
        const row = child as HTMLElement;
        if (row.dataset?.conversationId === target.anchorId) {
          anchorEl = row;
          break;
        }
      }
      const lastRow = ul.lastElementChild as HTMLElement | null;
      if (anchorEl && lastRow) {
        const viewportHeight =
          isContainerScroll && container
            ? container.clientHeight
            : pageScroller
              ? pageScroller.clientHeight
              : typeof window !== 'undefined'
                ? window.innerHeight
                : 0;
        const availableBelow = lastRow.getBoundingClientRect().bottom - anchorEl.getBoundingClientRect().top + target.anchorOffset;
        hasRoomBelowAnchor = viewportHeight <= 0 || availableBelow >= viewportHeight - 1;
      }
    }
    const step = nextListRestoreStep({
      showList,
      hideList: listPausedOrHidden,
      listRefetchFailed,
      loaded: list.loaded,
      itemIds: items.map((c) => c.id),
      pageCount: list.pageCount,
      hasMore: list.hasMore,
      loadingMore: list.loadingMore,
      loadFailed: list.loadFailed,
      target,
      wasHidden: wasListHiddenRef.current,
      savedScrollTop: isContainerScroll ? listScrollTopRef.current : windowScrollYRef.current,
      hasRoomBelowAnchor,
    });
    if (!hideList && list.loaded) wasListHiddenRef.current = false;
    if (!listPausedOrHidden && list.loaded) wasListPausedOrHiddenRef.current = false;
    if (step === 'load_more') {
      list.loadMore();
      return;
    }
    if (step === 'restore_scroll') {
      const target = restoreTargetRef.current;
      restoreTargetRef.current = null;
      const ul = listUlRef.current;
      let anchorRow: HTMLElement | null = null;
      if (target?.anchorId && ul) {
        for (const child of ul.children ?? []) {
          const row = child as HTMLElement;
          if (row.dataset?.conversationId === target.anchorId) {
            anchorRow = row;
            break;
          }
        }
      }
      programmaticScrollRef.current = true;
      try {
        if (isContainerScroll && container) {
          if (listScrollTopRef.current > 0) container.scrollTop = listScrollTopRef.current;
          if (anchorRow && target) {
            const delta = anchorRow.getBoundingClientRect().top - container.getBoundingClientRect().top - target.anchorOffset;
            container.scrollTop = Math.max(0, container.scrollTop + delta);
          }
        } else if (pageScroller) {
          if (windowScrollYRef.current > 0) pageScroller.scrollTop = windowScrollYRef.current;
          if (anchorRow && target) {
            const delta = anchorRow.getBoundingClientRect().top - pageScroller.getBoundingClientRect().top - target.anchorOffset;
            if (Math.abs(delta) > 1) pageScroller.scrollTop = Math.max(0, pageScroller.scrollTop + delta);
          }
        } else if (typeof window !== 'undefined') {
          if (windowScrollYRef.current > 0) window.scrollTo({ top: windowScrollYRef.current, behavior: 'instant' });
          if (anchorRow && target) {
            const delta = anchorRow.getBoundingClientRect().top - target.anchorOffset;
            if (Math.abs(delta) > 1) window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: 'instant' });
          }
        }
      } finally {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            programmaticScrollRef.current = false;
          });
        } else {
          programmaticScrollRef.current = false;
        }
      }
    }
  }, [showList, hideList, covered, listPausedOrHidden, listRefetchFailed, list.loaded, list.pageCount, list.hasMore, list.loadingMore, list.loadFailed, items]); // eslint-disable-line react-hooks/exhaustive-deps
  const backRef = useRef<HTMLButtonElement>(null);
  // Switching panes moves the focus with it (WCAG 2.4.3): to the back control when the conversation opens, to the open row when the list returns.
  const openReading = (id: string) => {
    setReading(true);
    setReaderOpened(id);
    requestAnimationFrame(() => backRef.current?.focus());
  };
  const closeReading = () => {
    setReading(false);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>('[data-testid="conversation-item"][aria-current="true"]')?.focus());
  };
  // A change of tab or filter starts a new list: the open thread is the first of it again.
  const change = (next: { [K in keyof InboxSearch]?: InboxSearch[K] | undefined }) => {
    listScrollTopRef.current = 0;
    windowScrollYRef.current = 0;
    lastVisibleAnchorRef.current = null;
    lastVisiblePageCountRef.current = 0;
    restoreTargetRef.current = null;
    setReading(false);
    setSelectedIds(new Set());
    setAssignTarget('');
    setBulkFeedback(null);
    setBulkError(null);
    onSearch(withSearch(search, { c: undefined, ...next }));
  };
  const invalidateInbox = () => void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
  const finishBulk = (
    kind: BulkFeedback['kind'],
    res: ConversationBulkResult,
    expectedOrg: string | null | undefined,
    expectedEpoch: number | undefined,
  ) => {
    if (expectedOrg !== undefined && !isSameOrgEpoch(expectedOrg, expectedEpoch)) return;
    setBulkError(null);
    setBulkFeedback({ kind, done: res.done.length, skipped: res.skipped.length });
    setSelectedIds(new Set());
    setAssignTarget('');
    invalidateInbox();
  };
  const bulkResolve = useMutation({
    mutationFn: ({ conversationIds, action }: { conversationIds: string[]; action: ConversationBulkResolveAction }) =>
      client.conversations.bulkResolve({ conversationIds, action }),
    onMutate: async ({ conversationIds, action }) => ({
      optimistic: await applyOptimisticConversationStatus(conversationIds, action, userId),
    }),
    onSuccess: (res, vars, context) => {
      if (res.skipped.length > 0) {
        rollbackOptimisticConversationStatus(
          context?.optimistic,
          res.skipped.map((s) => s.conversationId),
        );
      }
      finishBulk(vars.action, res, context?.optimistic.org, context?.optimistic.orgEpoch);
    },
    onError: (err, _vars, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      rollbackOptimisticConversationStatus(context?.optimistic);
      toast(errorMessage(err), 'error');
      setBulkError(err);
    },
  });
  const bulkAssign = useMutation({
    mutationFn: ({ conversationIds, assigneeUserId }: { conversationIds: string[]; assigneeUserId: string | null }) =>
      client.conversations.bulkAssign({ conversationIds, assigneeUserId }),
    onMutate: async ({ conversationIds, assigneeUserId }) => ({
      optimistic: await applyOptimisticConversationAssignee(conversationIds, assigneeUserId, userId),
    }),
    onSuccess: (res, _vars, context) => {
      if (res.skipped.length > 0) {
        rollbackOptimisticConversationAssignee(
          context?.optimistic,
          res.skipped.map((s) => s.conversationId),
        );
      }
      finishBulk('assign', res, context?.optimistic.org, context?.optimistic.orgEpoch);
    },
    onError: (err, _vars, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      rollbackOptimisticConversationAssignee(context?.optimistic);
      toast(errorMessage(err), 'error');
      setBulkError(err);
    },
  });
  const shortcutResolve = useMutation({
    mutationFn: (conversationId: string) => client.conversations.resolve({ conversationId }),
    onMutate: async (conversationId) => ({
      optimistic: await applyOptimisticConversationStatus([conversationId], 'resolve', userId),
    }),
    onSuccess: (_res, conversationId, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      setBulkError(null);
      setSelectedIds((prev) => {
        if (!prev.has(conversationId)) return prev;
        const next = new Set(prev);
        next.delete(conversationId);
        return next;
      });
      invalidateInbox();
    },
    onError: (err, _conversationId, context) => {
      if (context && !isSameOrgEpoch(context.optimistic.org, context.optimistic.orgEpoch)) return;
      rollbackOptimisticConversationStatus(context?.optimistic);
      toast(errorMessage(err), 'error');
      setBulkError(err);
    },
  });
  const bulkBusy = bulkResolve.isPending || bulkAssign.isPending;
  const pendingBulkAction: 'resolve' | 'reopen' | 'assign' | null = bulkResolve.isPending
    ? (bulkResolve.variables?.action ?? 'resolve')
    : bulkAssign.isPending
      ? 'assign'
      : null;
  const activeSummary = openId ? items.find((c) => c.id === openId) ?? null : null;
  const detailQueryOpts = openId ? conversationDetailQueryOptions(openId, streamLive) : null;
  const cachedActiveDetail =
    detailQueryOpts && typeof queryClient.getQueryData === 'function'
      ? queryClient.getQueryData<ConversationDetail | undefined>(detailQueryOpts.queryKey)
      : undefined;
  const activeThread = activeSummary ?? cachedActiveDetail?.conversation ?? null;
  const activeCanResolve =
    canWrite &&
    readingVisible &&
    openId !== null &&
    (activeThread
      ? activeThread.status !== 'resolved' && (activeThread.kind === 'comment_thread' || canWriteDirect)
      : status !== 'resolved' && canWriteDirect);
  const shortcutHandlerRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    shortcutHandlerRef.current = (e: KeyboardEvent) => {
      const doc = typeof document === 'undefined' ? null : document;
      const action = resolveInboxShortcut({
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        isComposing: e.isComposing,
        keyCode: e.keyCode,
        covered,
        activated,
        editable: isShortcutEditableTarget(e.target, doc?.activeElement),
        hasBlockingOverlay: hasBlockingShortcutOverlay(doc),
        canWrite,
        itemIds: items.map((c) => c.id),
        openId,
        activeCanResolve,
        readingVisible,
      });
      if (!action) return;
      e.preventDefault();
      if (action.type === 'open') {
        captureAnchorNow();
        if (!split) openReading(action.conversationId);
        onSearch({ ...search, c: action.conversationId });
        const row = listUlRef.current?.querySelector?.(`[data-conversation-id="${action.conversationId}"]`) as HTMLElement | null | undefined;
        row?.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      if (action.type === 'composer') {
        if (openId) setComposerSignal((prev) => ({ conversationId: openId, mode: action.mode, seq: (prev?.seq ?? 0) + 1 }));
        return;
      }
      if (!bulkBusy && !shortcutResolve.isPending) {
        shortcutResolve.mutate(action.conversationId);
      }
    };
  });
  useEffect(() => {
    if (!activated || covered || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => shortcutHandlerRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activated, covered]);
  // The first thread of a list is opened for good once the current list query succeeds (never from stale cache while re-verifying or after a refetch error): answering it moves it to another tab, and it stays on screen (the address names it from then on).
  const first = listReady ? items[0]?.id : undefined;
  // A thread the reader may no longer read has just gone: it is not opened again from the list that still holds it until the next poll.
  const gone = useRef<string | null>(null);
  const requestStatusTabFocus = usePendingStatusTabFocus(workspaceRef, status, showList && !covered);
  // The open thread is gone (the reader may not read it, or its customer was erased): leave it and move focus to the status tabs if focus lived in the thread or fell to body (#2358).
  const leave = () => {
    const doc = readingRef.current?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document);
    if (isFocusLost(doc) || Boolean(doc?.activeElement && readingRef.current?.contains(doc.activeElement))) {
      requestStatusTabFocus();
    }
    gone.current = openId;
    change({});
  };
  const leaveAfterErase = () => {
    requestStatusTabFocus();
    gone.current = openId;
    change({});
  };
  useEffect(() => {
    if (!covered && listReady && !search.c && first && first !== gone.current) {
      autoOpened.current = first;
      onSearch({ ...search, c: first });
    }
  }, [covered, listReady, search.c, first]); // eslint-disable-line react-hooks/exhaustive-deps
  const [text, setText] = useState(search.q ?? '');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const typed = useDebounced(text.trim(), SEARCH_PAUSE_MS);
  useEffect(() => {
    if ((search.q ?? '') !== typed) change({ q: typed === '' ? undefined : typed });
  }, [typed]); // eslint-disable-line react-hooks/exhaustive-deps
  const channelList = (channels.data ?? []).filter((c) => c.status !== 'revoked');
  // Nothing connected (the channel list has loaded and holds none): the empty New tab says so instead of "no new conversations".
  // "Nothing connected" counts the Inbox's own email connection too (made by the first customer mail): an org that only receives forwarded email is not unconnected.
  const everyChannel = useQuery({ ...orpc.channels.list.queryOptions({ input: { includeMessaging: true, includeEmail: true } }), enabled: activated && !covered });
  const noChannels = everyChannel.data !== undefined && everyChannel.data.every((c) => c.status === 'revoked');
  // Neither empty text is drawn until that list has answered (or failed, when the ordinary empty text stands): a list that finishes first must not say "all clear" to an org
  // with no channel for a moment.
  const emptyReady = showListContent && (everyChannel.data !== undefined || everyChannel.isError);
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: activated });
  const orderHintId = useId();
  const activeFilterCount =
    (search.channel ? 1 : 0) +
    (search.kind ? 1 : 0) +
    (search.assignee ? 1 : 0) +
    (search.intent ? 1 : 0) +
    (canWrite && status === 'new' && search.order === 'intent' ? 1 : 0);
  const everyChannelList = (everyChannel.data ?? []).filter((c) => c.status !== 'revoked');
  const selectedChannelName = search.channel
    ? facets.data?.byChannel?.find((c) => c.connectionId === search.channel)?.displayName ??
      everyChannelList.find((c) => c.id === search.channel)?.displayName ??
      channelList.find((c) => c.id === search.channel)?.displayName ??
      search.channel
    : null;
  const filterChannelOptions =
    search.channel && !channelList.some((c) => c.id === search.channel)
      ? [...channelList, { id: search.channel, displayName: selectedChannelName ?? search.channel }]
      : channelList;
  const activeChips: FilterChip[] = [];
  if (selectedChannelName) {
    activeChips.push({
      id: 'channel',
      label: ti('filters.channel'),
      value: selectedChannelName,
      onRemove: () => change({ channel: undefined }),
      removeLabel: ti('filters.removeChip', { label: selectedChannelName }),
    });
  }
  if (search.kind) {
    const kindLabel = t(`kind.${search.kind}`);
    activeChips.push({
      id: 'kind',
      label: ti('filters.kind'),
      value: kindLabel,
      onRemove: () => change({ kind: undefined }),
      removeLabel: ti('filters.removeChip', { label: kindLabel }),
    });
  }
  if (search.assignee) {
    const assigneeLabel = ti(search.assignee === 'me' ? 'filters.assigneeMe' : 'filters.assigneeNone');
    activeChips.push({
      id: 'assignee',
      label: ti('filters.assignee'),
      value: assigneeLabel,
      onRemove: () => change({ assignee: undefined }),
      removeLabel: ti('filters.removeChip', { label: assigneeLabel }),
    });
  }
  if (search.intent) {
    const intentLabel = search.intent === 'none' ? ti('filters.intentNone') : tn(`label.${search.intent}`);
    activeChips.push({
      id: 'intent',
      label: ti('filters.intent'),
      value: intentLabel,
      onRemove: () => change({ intent: undefined }),
      removeLabel: ti('filters.removeChip', { label: intentLabel }),
    });
  }
  if (canWrite && status === 'new' && search.order === 'intent') {
    activeChips.push({
      id: 'order',
      label: tn('order'),
      onRemove: () => change({ order: undefined }),
      removeLabel: ti('filters.removeChip', { label: tn('order') }),
    });
  }
  const showNoChannels = !hideList && emptyReady && items.length === 0 && noChannels && !search.q && status === 'new';
  const facetsLoaded = facets.isSuccess && !facets.isPlaceholderData;
  const showFacetCounts =
    activated &&
    !initialFacetsVerifyPending &&
    !facets.isError &&
    !facets.isPlaceholderData &&
    facets.data !== undefined;
  const paneClass = 'min-h-0 min-w-0';
  const crmToggleButton = (
    <Button
      type="button"
      variant={crmDrawerOpen ? 'secondary' : 'outline'}
      size="sm"
      aria-expanded={crmDrawerOpen}
      aria-controls={crmDrawerId}
      aria-label={crmDrawerOpen ? ti('crmDrawer.hide') : ti('crmDrawer.show')}
      data-testid="inbox-crm-drawer-toggle"
      className={cn('h-7 gap-1.5 rounded-lg px-2.5 text-xs', TOUCH_BUTTON)}
      onClick={toggleCrmDrawer}
    >
      <NavIcon name="appCrm" className="size-3.5" />
      <span>{ti('crmDrawer.toggle')}</span>
    </Button>
  );
  return (
    <div ref={workspaceRef} className="flex min-h-0 flex-1 flex-col" data-testid="inbox" data-reading={reading}>
      {/* 3-column Customer Inbox workspace on desktop (Col 1: 210px facets, Col 2: 304px-320px list, Col 3: 1fr thread + toggleable CRM drawer; #12162). */}
      <div className="flex min-h-0 flex-1 flex-col overflow-x-clip bg-muted/40 xl:grid xl:grid-cols-[210px_304px_minmax(0,1fr)] xl:gap-2.5 xl:overflow-hidden xl:p-2.5 2xl:grid-cols-[210px_320px_minmax(0,1fr)]">
        {split && (
          <InboxFacetRail
            slug={slug}
            status={status}
            search={search}
            facets={facets.data}
            facetsLoaded={facetsLoaded}
            facetsError={facets.isError}
            onRetryFacets={() => void facets.refetch()}
            showCounts={showFacetCounts}
            canWrite={canWrite}
            onChange={change}
            crmNavItems={crmNavItems}
            settingsOpen={settingsOpen}
            onOpenSettings={onOpenSettings}
            settingsTriggerRef={settingsTriggerRef}
          />
        )}
        {showList && (
        <section
          ref={listRef}
          aria-label={t('listLabel')}
          className={cn(paneClass, 'ludy-pane flex flex-col overflow-x-clip bg-card xl:overflow-hidden xl:rounded-2xl xl:border xl:border-border/70 xl:shadow-xs')}
          data-testid="inbox-list"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) captureAnchorNow();
          }}
        >
          <div className="shrink-0 space-y-2 border-b border-border/60 p-3">
            {!split && (
              <Tabs value={status} onValueChange={(v) => change({ status: v === 'new' ? undefined : (v as InboxSearch['status']) })}>
                <TabsList className="w-full">
                  {STATUSES.map((s) => (
                    <TabsTrigger key={s} value={s} className="text-xs" data-testid={`conversation-tab-${s}`}>
                      {t(`status.${s}`)}
                      {activated && !initialCountsVerifyPending && !counts.isError && counts.data ? (
                        <span className="ml-1 text-xs text-muted-foreground tabular-nums">{counts.data[s]}</span>
                      ) : null}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            )}
            <FilterBar
              role="search"
              aria-label={ti('filters.label')}
              className="gap-1.5 [&>div:first-child]:min-h-0"
              search={
                <div className="relative min-w-0 flex-1">
                  <label htmlFor="inbox-search" className="sr-only">
                    {ti('searchLabel')}
                  </label>
                  <NavIcon
                    name="search"
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    ref={searchInputRef}
                    id="inbox-search"
                    type="search"
                    value={text}
                    maxLength={100}
                    placeholder={ti('searchPlaceholder')}
                    onChange={(e) => setText(e.target.value)}
                    className={cn(
                      'h-8.5 rounded-lg border-border/70 bg-muted/40 pl-8 md:text-sm focus-visible:bg-background [&::-webkit-search-cancel-button]:appearance-none',
                      text && 'pr-12 sm:pr-8 pointer-coarse:pr-12',
                    )}
                  />
                  {text && (
                    <button
                      type="button"
                      aria-label={ti('searchClear')}
                      onClick={() => {
                        setText('');
                        searchInputRef.current?.focus();
                      }}
                      className={cn(
                        'absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-sm:min-w-11 pointer-coarse:min-w-11',
                        TOUCH_BUTTON,
                      )}
                    >
                      <NavIcon name="close" className="size-3.5" />
                    </button>
                  )}
                </div>
              }
              actions={
                <Popover>
                  <PopoverTrigger
                    data-testid="inbox-more-filters-trigger"
                    aria-label={activeFilterCount > 0 ? ti('filters.moreCount', { count: String(activeFilterCount) }) : ti('filters.more')}
                    render={
                      <Button
                        type="button"
                        variant={activeFilterCount > 0 ? 'secondary' : 'outline'}
                        size="sm"
                        className={cn('h-8.5 shrink-0 gap-1.5 rounded-lg px-2.5 text-xs', TOUCH_BUTTON)}
                      />
                    }
                  >
                    <span>{ti('filters.more')}</span>
                    {activeFilterCount > 0 && (
                      <span
                        data-testid="inbox-more-filters-count"
                        className="inline-flex min-w-4.5 items-center justify-center rounded-full bg-primary px-1 text-xs font-medium text-primary-foreground tabular-nums"
                      >
                        {activeFilterCount}
                      </span>
                    )}
                  </PopoverTrigger>
                  <PopoverContent data-testid="inbox-more-filters-popover" align="end" className="w-80 space-y-3">
                    <PopoverTitle>{ti('filters.moreTitle')}</PopoverTitle>
                    <label className="block text-xs font-medium text-muted-foreground">
                      <span className="mb-1 block">{ti('filters.channel')}</span>
                      <NativeSelect
                        size="sm"
                        className="w-full"
                        aria-label={ti('filters.channel')}
                        value={search.channel ?? ''}
                        onChange={(e) => change({ channel: e.target.value === '' ? undefined : e.target.value })}
                        data-testid="inbox-channel"
                      >
                        <option value="">{ti('filters.channelAll')}</option>
                        {filterChannelOptions.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.displayName}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                    <label className="block text-xs font-medium text-muted-foreground">
                      <span className="mb-1 block">{ti('filters.kind')}</span>
                      <NativeSelect
                        size="sm"
                        className="w-full"
                        aria-label={ti('filters.kind')}
                        value={search.kind ?? ''}
                        onChange={(e) => change({ kind: e.target.value === '' ? undefined : (e.target.value as InboxSearch['kind']) })}
                        data-testid="inbox-kind"
                      >
                        <option value="">{ti('filters.kindAll')}</option>
                        <option value="comment_thread">{t('kind.comment_thread')}</option>
                        <option value="direct">{t('kind.direct')}</option>
                        <option value="email">{t('kind.email')}</option>
                        <option value="lead">{t('kind.lead')}</option>
                      </NativeSelect>
                    </label>
                    <label className="block text-xs font-medium text-muted-foreground">
                      <span className="mb-1 block">{ti('filters.assignee')}</span>
                      <NativeSelect
                        size="sm"
                        className="w-full"
                        value={search.assignee ?? ''}
                        onChange={(e) => change({ assignee: e.target.value === '' ? undefined : (e.target.value as InboxSearch['assignee']) })}
                        data-testid="inbox-assignee"
                      >
                        <option value="">{ti('filters.assigneeAll')}</option>
                        <option value="me">{ti('filters.assigneeMe')}</option>
                        <option value="none">{ti('filters.assigneeNone')}</option>
                      </NativeSelect>
                    </label>
                    <label className="block text-xs font-medium text-muted-foreground">
                      <span className="mb-1 block">{ti('filters.intent')}</span>
                      <NativeSelect
                        size="sm"
                        className="w-full"
                        value={search.intent ?? ''}
                        onChange={(e) => change({ intent: e.target.value === '' ? undefined : (e.target.value as InboxSearch['intent']) })}
                        data-testid="inbox-intent"
                      >
                        <option value="">{ti('filters.intentAll')}</option>
                        {CONVERSATION_INTENTS.map((intent) => (
                          <option key={intent} value={intent}>
                            {tn(`label.${intent}`)}
                          </option>
                        ))}
                        <option value="none">{ti('filters.intentNone')}</option>
                      </NativeSelect>
                    </label>
                    {canWrite && status === 'new' && (
                      <div className="space-y-1 border-t border-border pt-2">
                        <label className={cn('flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground', TOUCH_BUTTON)}>
                          <Checkbox
                            checked={search.order === 'intent'}
                            aria-describedby={orderHintId}
                            data-testid="inbox-order-intent"
                            onCheckedChange={(checked) => change({ order: checked === true ? 'intent' : undefined })}
                          />
                          {tn('order')}
                        </label>
                        <p id={orderHintId} className="text-xs text-subtle-foreground">
                          {tn('orderHint')}
                        </p>
                      </div>
                    )}
                    {activeFilterCount > 0 && (
                      <div className="border-t border-border pt-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className={cn('w-full', TOUCH_BUTTON)}
                          data-testid="inbox-more-filters-clear"
                          onClick={() => change({ channel: undefined, kind: undefined, assignee: undefined, intent: undefined, order: undefined })}
                        >
                          {ti('filters.clearSecondary')}
                        </Button>
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
              }
              activeChips={
                activeChips.length > 0 ? (
                  <ActiveFilterChips
                    chips={activeChips}
                    data-testid="inbox-active-filters"
                    className="max-w-full [&_[data-slot=filter-chip]]:max-w-full [&_[data-slot=filter-chip]>span]:min-w-0 [&_[data-slot=filter-chip]>span]:truncate"
                    {...(activeChips.length > 1
                      ? {
                          onClearAll: () =>
                            change({ channel: undefined, kind: undefined, assignee: undefined, intent: undefined, order: undefined }),
                        }
                      : {})}
                    clearAllLabel={ti('filters.clearSecondary')}
                  />
                ) : undefined
              }
            />
            {!hideList && ai === 'budget' && status === 'new' && (
              <p className="text-xs text-muted-foreground" role="status">
                {tn('budget')}
              </p>
            )}
            {canWrite && showListContent && items.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs" data-testid="inbox-selection-bar">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={bulkBusy}
                    data-testid="inbox-bulk-select-visible"
                    className={cn('h-7 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground', TOUCH_BUTTON)}
                    onClick={() => {
                      setBulkError(null);
                      setBulkFeedback(null);
                      setSelectedIds((prev) => selectVisibleIds(prev, items));
                    }}
                  >
                    {selectedIds.size > 0
                      ? ti('bulk.selectAll')
                      : ti('bulk.selectVisible', { count: String(Math.min(items.length, CONVERSATION_BULK_MAX)) })}
                  </Button>
                  {selectedIds.size > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={bulkBusy}
                      data-testid="inbox-bulk-clear-top"
                      className={cn('h-7 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground', TOUCH_BUTTON)}
                      onClick={() => setSelectedIds(new Set())}
                    >
                      {ti('bulk.clear')}
                    </Button>
                  )}
                </div>
                <span className="hidden text-subtle-foreground xl:inline" data-testid="inbox-shortcuts-hint">
                  {ti('shortcutsHint')}
                </span>
              </div>
            )}
          </div>
          {canWrite && !hideList && (bulkError !== null || bulkFeedback !== null) && (
            <div className="shrink-0 space-y-1.5 border-b border-border/60 px-3 py-2">
              {bulkError !== null && (
                <Alert variant="destructive" data-testid="inbox-bulk-error">
                  <AlertDescription className="flex items-center justify-between gap-2 text-xs">
                    <span>{errorMessage(bulkError)}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={ti('bulk.dismissResult')}
                      className={cn('h-6 px-1.5 text-xs max-sm:min-w-11 pointer-coarse:min-w-11', TOUCH_BUTTON)}
                      onClick={() => setBulkError(null)}
                    >
                      <NavIcon name="close" className="size-3.5" />
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {bulkFeedback !== null && (
                <Alert role="status" data-testid="inbox-bulk-result">
                  <AlertDescription className="flex items-center justify-between gap-2 text-xs text-foreground">
                    <span>
                      {bulkFeedback.done === 0
                        ? ti('bulk.noneChanged', { skipped: String(bulkFeedback.skipped) })
                        : [
                            ti(
                              bulkFeedback.kind === 'resolve'
                                ? 'bulk.doneResolve'
                                : bulkFeedback.kind === 'reopen'
                                  ? 'bulk.doneReopen'
                                  : 'bulk.doneAssign',
                              { done: String(bulkFeedback.done) },
                            ),
                            bulkFeedback.skipped > 0 ? ti('bulk.partialSkipped', { skipped: String(bulkFeedback.skipped) }) : null,
                          ]
                            .filter(Boolean)
                            .join(' ')}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={ti('bulk.dismissResult')}
                      className={cn('h-6 px-1.5 text-xs max-sm:min-w-11 pointer-coarse:min-w-11', TOUCH_BUTTON)}
                      onClick={() => setBulkFeedback(null)}
                    >
                      <NavIcon name="close" className="size-3.5" />
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}
          <div
            ref={listScrollRef}
            onScroll={(e) => scheduleScrollCapture(e.currentTarget.scrollTop)}
            className="scroll-fade-y scroll-fade-6 scroll-py-6 flex min-h-0 flex-1 flex-col overscroll-contain xl:overflow-y-auto"
          >
            {showListSkeleton && (
              <div className={!covered && list.verifyingOffline ? 'p-3' : 'px-3 py-2'}>
                {!covered && list.verifyingOffline ? <OfflineVerifyNotice testId="inbox-list-offline" /> : <RowsSkeleton rows={6} />}
              </div>
            )}
            {activated && !hideList && listRefetchFailed && (
              <div className="p-3">
                <PaneError message={errorMessage(list.error)} onRetry={list.retry} testId="inbox-list-error" />
              </div>
            )}
            {showNoChannels && (
              split ? (
                <div className="flex min-h-36 flex-1 items-center justify-center px-4 py-8 text-center">
                  <p className="text-xs text-muted-foreground">{ti('noConversationsYet')}</p>
                </div>
              ) : (
                <NoChannelsEmpty slug={slug} address={org.data?.conversationAddress ?? null} canConnect={canWrite} />
              )
            )}
            {!hideList && emptyReady && items.length === 0 && !(noChannels && !search.q && status === 'new') && <PaneEmpty title={search.q ? ti('noMatch') : ti(`empty.${status}`)} hint={!search.q && status === 'new' ? ti('emptyNewHint') : undefined} testId="inbox-list-empty" />}
            {activated && !listRefetchFailed && items.length > 0 && (
              <div className={hideList ? 'hidden' : undefined} data-testid="inbox-list-content">
                <ul ref={listUlRef} className="space-y-0.5 p-2">
                  {items.map((c) => {
                    const isSelected = selectedIds.has(c.id);
                    return (
                      <ConversationListItem
                        key={c.id}
                        conversation={c}
                        open={c.id === openId}
                        overdueReplyMinutes={overdueReplyMinutes}
                        nowMs={overdueNowMs}
                        selectable={canWrite}
                        selected={isSelected}
                        selectionDisabled={bulkBusy || (!isSelected && selectedIds.size >= CONVERSATION_BULK_MAX)}
                        onToggleSelect={() => {
                          setBulkError(null);
                          setBulkFeedback(null);
                          setSelectedIds((prev) => toggleSelectedId(prev, c.id));
                        }}
                        onOpen={() => {
                          captureAnchorNow();
                          openReading(c.id);
                          onSearch({ ...search, c: c.id });
                        }}
                        suggested={suggested.get(c.id) ?? null}
                      />
                    );
                  })}
                </ul>
                <div className="p-3 pt-0 empty:hidden">
                  <LoadOlderConversations hasMore={list.hasMore} loading={list.loadingMore} failed={list.loadFailed} onLoad={list.loadMore} />
                </div>
              </div>
            )}
            {activated && !hideList && !listRefetchFailed && search.q && list.searchPartial && <SearchOlderMessages older={older} days={CONVERSATION_SEARCH_DAYS} />}
          </div>
          {canWrite && !hideList && selectedIds.size > 0 && (
            <InboxBulkActionBar
              status={status}
              selectedCount={selectedIds.size}
              members={members}
              assignTarget={assignTarget}
              onAssignTargetChange={setAssignTarget}
              busy={bulkBusy}
              pendingAction={pendingBulkAction}
              onResolve={() => {
                if (bulkBusy || selectedIds.size === 0) return;
                bulkResolve.reset?.();
                setBulkError(null);
                bulkResolve.mutate({ conversationIds: [...selectedIds], action: 'resolve' });
              }}
              onReopen={() => {
                if (bulkBusy || selectedIds.size === 0) return;
                bulkResolve.reset?.();
                setBulkError(null);
                bulkResolve.mutate({ conversationIds: [...selectedIds], action: 'reopen' });
              }}
              onAssign={() => {
                if (bulkBusy || selectedIds.size === 0) return;
                const target = parseBulkAssignTarget(assignTarget);
                if (target === undefined) return;
                bulkAssign.reset?.();
                setBulkError(null);
                bulkAssign.mutate({ conversationIds: [...selectedIds], assigneeUserId: target });
              }}
              onClear={() => {
                setSelectedIds(new Set());
                setAssignTarget('');
              }}
            />
          )}
        </section>
        )}
        {showReading && (
        <section
          ref={readingRef}
          aria-label={t('threadLabel')}
          className={cn(
            paneClass,
            'flex flex-1 flex-col',
            openId
              ? crmDrawerOpen
                ? 'xl:grid xl:grid-cols-[minmax(0,1fr)_18rem] xl:gap-2.5 xl:overflow-hidden 2xl:grid-cols-[minmax(0,1fr)_19.5rem]'
                : 'xl:overflow-hidden'
              : 'overflow-hidden bg-card xl:rounded-2xl xl:border xl:border-border/70 xl:shadow-xs',
            !readingVisible && 'hidden',
          )}
          data-testid="inbox-reading"
        >
          {openId ? (
            <>
              <div className="ludy-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card xl:rounded-2xl xl:border xl:border-border/70 xl:shadow-xs">
                <div className="shrink-0 border-b border-border/60 px-3 py-1.5 xl:hidden">
                  <Button ref={backRef} type="button" variant="ghost" size="sm" className="-ml-1" data-testid="inbox-back" onClick={closeReading}>
                    <NavIcon name="expand" className="rotate-90" />
                    {ti('back')}
                  </Button>
                </div>
                <ConversationThread
                  key={openId}
                  conversationId={openId}
                  headerActions={split ? crmToggleButton : undefined}
                  composerSignal={composerSignal}
                  paused={covered || !readingVisible}
                  verifyOnMount={deferredInitialOpen}
                  onGone={leave}
                  onErased={leaveAfterErase}
                  onOpenConversation={(id) => onSearch({ ...search, c: id })}
                />
              </div>
              {(!split || crmDrawerOpen) && (
                <aside
                  id={crmDrawerId}
                  aria-label={ti('crmDrawer.label')}
                  data-testid="inbox-crm-drawer"
                  className="min-h-0 min-w-0 border-t border-border/70 bg-card xl:overflow-y-auto xl:overscroll-contain xl:rounded-2xl xl:border xl:border-border/70 xl:shadow-xs"
                >
                  <ContactPanel key={openId} conversationId={openId} paused={covered || !readingVisible} verifyOnMount={deferredInitialOpen} onOpen={(id) => onSearch({ ...search, c: id })} onErased={leaveAfterErase} />
                </aside>
              )}
            </>
          ) : split && showNoChannels ? (
            <NoChannelsEmpty slug={slug} address={org.data?.conversationAddress ?? null} canConnect={canWrite} />
          ) : (
            <PaneEmpty title={t('pick')} icon="inbox" testId="inbox-reading-empty" />
          )}
        </section>
        )}
      </div>
    </div>
  );
}
