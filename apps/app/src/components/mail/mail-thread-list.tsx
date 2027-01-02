// SPDX-License-Identifier: AGPL-3.0-only
// Pane 2 of Ludy Mail: Search bar, quick filters, bulk action bar, and WCAG-valid thread list
// (uses role="grid"/role="row"/role="gridcell" when row action controls are active, and role="listbox"/role="option"
// with zero nested interactive descendants when plain selection is rendered).
import { useRef, type RefObject } from 'react';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import {
  MailArchiveIcon,
  MailComposeIcon,
  MailImportantIcon,
  MailInboxIcon,
  MailPaperclipIcon,
  MailReadIcon,
  MailSpamIcon,
  MailStarIcon,
  MailTrashIcon,
  MailUnreadIcon,
} from './mail-icons.tsx';
import {
  insertMailSearchToken,
  parseMailSearchQuery,
  removeMailSearchToken,
  type MailSearchScope,
  type MailSearchToken,
} from './mail-search-filters.ts';
import {
  MAIL_AI_CATEGORY_LABELS,
  formatMailTimestamp,
  formatParticipantLabel,
} from './mail-utils.ts';
import type { MailQuickFilter, MailSyncStatus, MailThreadSummaryView } from './types.ts';

export interface MailThreadListLabels {
  fromChip: string;
  fromChipAria: string;
  removeFilterAria: (label: string) => string;
  tokenHasAttachment: string;
  tokenUnread: string;
  tokenFlagged: string;
  tokenImportant: string;
  markImportant: string;
  tokenFromPrefix: string;
  activeFiltersAria: string;
  searchResultsTitle: string;
  searchScopeAria: string;
  searchScopeMailbox: string;
  searchScopeMailboxNote: string;
  searchScopeFolderEmpty: string;
}

const DEFAULT_LIST_LABELS: MailThreadListLabels = {
  fromChip: 'from:',
  fromChipAria: 'Thêm bộ lọc người gửi from: và đưa con trỏ vào ô tìm kiếm',
  removeFilterAria: (label) => `Bỏ bộ lọc ${label}`,
  tokenHasAttachment: 'Có tệp',
  tokenUnread: 'Chưa đọc',
  tokenFlagged: 'Gắn sao',
  tokenImportant: 'Quan trọng',
  markImportant: 'Đánh dấu hội thoại quan trọng',
  tokenFromPrefix: 'Từ',
  activeFiltersAria: 'Các bộ lọc đang áp dụng trong từ khóa',
  searchResultsTitle: 'Kết quả tìm kiếm',
  searchScopeAria: 'Phạm vi tìm kiếm',
  searchScopeMailbox: 'Cả hộp thư',
  searchScopeMailboxNote: 'Không gồm thư mục thư rác và thùng rác.',
  searchScopeFolderEmpty: 'Chỉ tìm trong thư mục này. Bấm Cả hộp thư để tìm ở các thư mục khác.',
};

export interface MailThreadListProps {
  folderTitle: string;
  threads: MailThreadSummaryView[];
  selectedThreadId: string | null;
  searchQuery: string;
  quickFilter: MailQuickFilter;
  /** Where the current search looks; null or left out when nothing is searched. */
  searchScope?: MailSearchScope | null | undefined;
  onSearchScopeChange?: ((scope: MailSearchScope) => void) | undefined;
  /** Folder names by id, to show where a result of a search over the whole mailbox is. */
  folderNames?: Readonly<Record<string, string>> | undefined;
  aiEnabled?: boolean | undefined;
  selectedIds?: string[] | undefined;
  syncStatus?: MailSyncStatus | undefined;
  searchInputRef?: RefObject<HTMLInputElement | null> | undefined;
  canCompose?: boolean | undefined;
  onSearchChange: (query: string) => void;
  onQuickFilterChange: (filter: MailQuickFilter) => void;
  onSelectThread: (threadId: string) => void;
  onThreadPrefetchStart?: ((threadId: string) => void) | undefined;
  onThreadPrefetchCancel?: ((threadId?: string) => void) | undefined;
  onToggleStar?: ((threadId: string, nextFlagged: boolean) => void) | undefined;
  onToggleImportant?: ((threadId: string, nextImportant: boolean) => void) | undefined;
  onToggleBulkSelect?: ((threadId: string, checked: boolean) => void) | undefined;
  onToggleSelectAll?: ((checked: boolean) => void) | undefined;
  onBulkArchive?: ((threadIds: string[]) => void) | undefined;
  onBulkTrash?: ((threadIds: string[]) => void) | undefined;
  onBulkMarkRead?: ((threadIds: string[]) => void) | undefined;
  onBulkMarkUnread?: ((threadIds: string[]) => void) | undefined;
  onBulkRestore?: ((threadIds: string[]) => void) | undefined;
  onBulkSpam?: ((threadIds: string[]) => void) | undefined;
  onOpenFolders?: (() => void) | undefined;
  onCompose?: (() => void) | undefined;
  loading?: boolean | undefined;
  hasMore?: boolean | undefined;
  loadingMore?: boolean | undefined;
  onLoadMore?: (() => void) | undefined;
  labels?: Partial<MailThreadListLabels> | undefined;
  className?: string | undefined;
}

const QUICK_FILTERS: ReadonlyArray<{ id: MailQuickFilter; label: string }> = [
  { id: 'all', label: 'Tất cả' },
  { id: 'unread', label: 'Chưa đọc' },
  { id: 'flagged', label: 'Gắn sao' },
  { id: 'important', label: 'Quan trọng' },
  { id: 'attachments', label: 'Có tệp' },
];

function ThreadRowSummary({
  thread,
  aiEnabled,
  folderNames,
  importantLabel,
}: {
  thread: MailThreadSummaryView;
  aiEnabled: boolean;
  folderNames: Readonly<Record<string, string>> | undefined;
  importantLabel: string;
}) {
  const isUnread = thread.unreadCount > 0;
  const senderText = formatParticipantLabel(thread.participants);
  // A Gmail label is a folder too: a mailbox search already shows it as one (#13992).
  const shownFolders = new Set(folderNames ? thread.folderIds?.map((folderId) => folderNames[folderId]) : []);

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          {isUnread && (
            <span
              className="size-2 shrink-0 rounded-full bg-primary"
              aria-label="Chưa đọc"
              data-testid={`mail-thread-unread-${thread.id}`}
            />
          )}
          <span
            className={cn(
              'truncate text-sm',
              isUnread ? 'font-semibold text-foreground' : 'font-medium text-foreground/90',
            )}
          >
            {senderText}
          </span>
          {thread.messageCount > 1 && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">({thread.messageCount})</span>
          )}
        </span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {formatMailTimestamp(thread.lastMessageAt)}
        </span>
      </div>

      <div className={cn('truncate text-sm', isUnread ? 'font-semibold text-foreground' : 'text-foreground/90')}>
        {thread.subject.trim() || '(Không có tiêu đề)'}
      </div>

      <p className="line-clamp-2 text-xs text-muted-foreground">{thread.snippet}</p>

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {folderNames &&
          thread.folderIds?.map((folderId) =>
            folderNames[folderId] ? (
              <Badge
                key={folderId}
                variant="outline"
                className="max-w-full"
                data-testid={`mail-thread-folder-${thread.id}-${folderId}`}
              >
                <span className="truncate">{folderNames[folderId]}</span>
              </Badge>
            ) : null,
          )}
        {thread.hasInvoiceCandidate && (
          <Badge variant="secondary" data-testid={`mail-thread-invoice-badge-${thread.id}`}>
            Hóa đơn
          </Badge>
        )}
        {aiEnabled && thread.aiCategory && (
          <Badge variant="proposal" data-testid={`mail-thread-ai-category-${thread.id}`}>
            AI: {MAIL_AI_CATEGORY_LABELS[thread.aiCategory]}
          </Badge>
        )}
        {thread.isImportant && (
          <Badge variant="warning" data-testid={`mail-thread-important-${thread.id}`}>
            {importantLabel}
          </Badge>
        )}
        {thread.labels
          .filter((label) => !shownFolders.has(label))
          .map((label) => (
            <Badge key={label} variant="outline" className="max-w-full">
              <span className="truncate">{label}</span>
            </Badge>
          ))}
        {thread.hasAttachments && (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" aria-label="Có tệp đính kèm">
            <MailPaperclipIcon className="size-3.5" />
          </span>
        )}
      </div>
    </>
  );
}

export function MailThreadList({
  folderTitle,
  threads,
  selectedThreadId,
  searchQuery,
  quickFilter,
  searchScope = null,
  onSearchScopeChange,
  folderNames,
  aiEnabled = false,
  selectedIds = [],
  syncStatus,
  searchInputRef,
  canCompose = true,
  onSearchChange,
  onQuickFilterChange,
  onSelectThread,
  onThreadPrefetchStart,
  onThreadPrefetchCancel,
  onToggleStar,
  onToggleImportant,
  onToggleBulkSelect,
  onToggleSelectAll,
  onBulkArchive,
  onBulkTrash,
  onBulkMarkRead,
  onBulkMarkUnread,
  onBulkRestore,
  onBulkSpam,
  onOpenFolders,
  onCompose,
  loading = false,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  labels,
  className,
}: MailThreadListProps) {
  const localSearchInputRef = useRef<HTMLInputElement | null>(null);
  const effectiveSearchInputRef = searchInputRef ?? localSearchInputRef;
  const listLabels: MailThreadListLabels = { ...DEFAULT_LIST_LABELS, ...labels };
  const parsedSearch = parseMailSearchQuery(searchQuery);
  const activeTokens = parsedSearch.tokens;
  const formatTokenLabel = (token: MailSearchToken): string => {
    switch (token.kind) {
      case 'has_attachment':
        return listLabels.tokenHasAttachment;
      case 'is_unread':
        return listLabels.tokenUnread;
      case 'is_flagged':
        return listLabels.tokenFlagged;
      case 'is_important':
        return listLabels.tokenImportant;
      case 'from':
        return `${listLabels.tokenFromPrefix}: ${token.value}`;
    }
  };
  const handleInsertFromToken = () => {
    const nextQuery = insertMailSearchToken(searchQuery, 'from:');
    onSearchChange(nextQuery);
    const input = effectiveSearchInputRef.current;
    if (input) {
      input.focus();
      if (typeof input.setSelectionRange === 'function') {
        try {
          input.setSelectionRange(nextQuery.length, nextQuery.length);
        } catch {
          // Some search input implementations reject setSelectionRange.
        }
      }
    }
  };
  const searchesMailbox = searchScope === 'mailbox';
  const rowFolderNames = searchesMailbox ? folderNames : undefined;
  const selectedSet = new Set(selectedIds);
  const selectedVisibleCount = threads.reduce(
    (count, thread) => (selectedSet.has(thread.id) ? count + 1 : count),
    0,
  );
  const allVisibleSelected = threads.length > 0 && selectedVisibleCount === threads.length;
  const someVisibleSelected = selectedVisibleCount > 0 && !allVisibleSelected;
  const hasBulkSelection = selectedIds.length > 0;
  const hasRowControls = Boolean(onToggleBulkSelect || onToggleStar);
  const hasQuickActions = Boolean(onBulkArchive || onBulkTrash || onBulkMarkRead || onBulkMarkUnread || onToggleImportant);

  const handleSelectAllChange = (checked: boolean) => {
    if (onToggleSelectAll) {
      onToggleSelectAll(checked);
      return;
    }
    if (!onToggleBulkSelect) return;
    for (const thread of threads) {
      const isChecked = selectedSet.has(thread.id);
      if (checked && !isChecked) onToggleBulkSelect(thread.id, true);
      if (!checked && isChecked) onToggleBulkSelect(thread.id, false);
    }
  };

  return (
    <section
      aria-label="Danh sách email"
      data-testid="mail-thread-list-pane"
      className={cn(
        'flex h-full min-h-0 flex-col border-r border-border bg-card text-card-foreground',
        className,
      )}
    >
      <header className="shrink-0">
        <div className="flex min-h-12 items-center justify-between gap-2 border-b border-border/70 px-3 lg:h-12">
          <div className="flex min-w-0 items-center gap-1.5">
            {onOpenFolders && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="lg:hidden max-md:min-h-11 max-md:min-w-11"
                aria-label="Mở danh sách hộp thư và thư mục"
                onClick={onOpenFolders}
                data-testid="mail-mobile-folders-btn"
              >
                <NavIcon name="menu" />
              </Button>
            )}
            <h1 className="truncate text-sm font-semibold text-foreground">
              {searchesMailbox ? listLabels.searchResultsTitle : folderTitle}
            </h1>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">({threads.length})</span>
          </div>
          <div className="flex items-center gap-1">
            {syncStatus && syncStatus.state === 'syncing' && (
              <Badge variant="secondary" data-testid="mail-sync-indicator">
                Đang đồng bộ...
              </Badge>
            )}
            {syncStatus && syncStatus.state === 'error' && (
              <Badge variant="destructive" data-testid="mail-sync-error-indicator">
                Lỗi đồng bộ
              </Badge>
            )}
            {onCompose && (
              <Button
                type="button"
                variant="default"
                size="sm"
                className="lg:hidden max-md:min-h-11"
                disabled={!canCompose}
                onClick={onCompose}
                data-testid="mail-mobile-compose-btn"
              >
                <MailComposeIcon />
                <span>Soạn</span>
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2 border-b border-border/60 px-3 py-2">
          <div className="relative flex items-center">
          <NavIcon
            name="search"
            className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground"
          />
          <Input
            ref={effectiveSearchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Tìm tiêu đề, người gửi/nhận..."
            aria-label="Tìm kiếm email"
            data-testid="mail-search-input"
            className="pl-8 pr-8"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              aria-label="Xóa từ khóa tìm kiếm"
              onClick={() => onSearchChange('')}
              data-testid="mail-search-clear-btn"
              className="absolute right-1.5 inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            >
              <NavIcon name="close" className="size-3.5" />
            </button>
          )}
        </div>

        {searchScope && onSearchScopeChange && (
          <div className="flex flex-col gap-1">
            <div
              className="flex min-w-0 items-center gap-1"
              role="group"
              aria-label={listLabels.searchScopeAria}
              data-testid="mail-search-scope"
            >
              {(['mailbox', 'folder'] as const).map((scope) => (
                <Button
                  key={scope}
                  type="button"
                  size="xs"
                  variant={searchScope === scope ? 'secondary' : 'ghost'}
                  aria-pressed={searchScope === scope}
                  data-testid={`mail-search-scope-${scope}`}
                  onClick={() => onSearchScopeChange(scope)}
                  className={cn(
                    'max-md:min-h-11',
                    scope === 'folder' ? 'min-w-0 shrink' : 'shrink-0',
                    searchScope === scope && 'border-border font-medium text-foreground',
                  )}
                >
                  <span className="truncate">{scope === 'mailbox' ? listLabels.searchScopeMailbox : folderTitle}</span>
                </Button>
              ))}
            </div>
            {searchesMailbox && (
              <p className="px-0.5 text-xs text-muted-foreground">{listLabels.searchScopeMailboxNote}</p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Bộ lọc nhanh">
          {QUICK_FILTERS.map((filter) => {
            const active = quickFilter === filter.id;
            return (
              <Button
                key={filter.id}
                type="button"
                size="xs"
                variant={active ? 'secondary' : 'ghost'}
                aria-pressed={active}
                data-testid={`mail-filter-${filter.id}`}
                onClick={() => onQuickFilterChange(filter.id)}
                className={cn(
                  'max-md:min-h-11',
                  active && 'border-border font-medium text-foreground',
                )}
              >
                {filter.label}
              </Button>
            );
          })}
          <Button
            type="button"
            size="xs"
            variant="outline"
            aria-label={listLabels.fromChipAria}
            data-testid="mail-filter-from-btn"
            onClick={handleInsertFromToken}
            className="font-mono max-md:min-h-11"
          >
            {listLabels.fromChip}
          </Button>
        </div>

        {activeTokens.length > 0 && (
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={listLabels.activeFiltersAria}
            data-testid="mail-active-search-chips"
          >
            {activeTokens.map((token) => {
              const tokenLabel = formatTokenLabel(token);
              return (
                <Button
                  key={token.id}
                  type="button"
                  size="xs"
                  variant="secondary"
                  aria-label={listLabels.removeFilterAria(tokenLabel)}
                  data-testid={`mail-active-search-chip-${token.kind}`}
                  onClick={() => onSearchChange(removeMailSearchToken(searchQuery, token))}
                  className="max-w-full gap-1 border border-border/80 font-medium text-foreground max-md:min-h-11"
                >
                  <span className="truncate">{tokenLabel}</span>
                  <NavIcon name="close" className="size-3 shrink-0" />
                </Button>
              );
            })}
          </div>
        )}

        {onToggleBulkSelect && threads.length > 0 && !hasBulkSelection && (
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground">
            <label className="inline-flex cursor-pointer items-center gap-2 max-md:min-h-11">
              <Checkbox
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected}
                aria-label={allVisibleSelected ? 'Bỏ chọn tất cả hội thoại' : 'Chọn tất cả hội thoại'}
                data-testid="mail-select-all-checkbox"
                onCheckedChange={(checked) => handleSelectAllChange(Boolean(checked))}
              />
              <span>Chọn tất cả</span>
            </label>
          </div>
        )}

        {hasBulkSelection && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-2.5 py-1.5 text-xs"
            data-testid="mail-bulk-bar"
          >
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-foreground max-md:min-h-11">
              {onToggleBulkSelect && (
                <Checkbox
                  checked={allVisibleSelected}
                  indeterminate={someVisibleSelected}
                  aria-label={allVisibleSelected ? 'Bỏ chọn tất cả hội thoại' : 'Chọn tất cả hội thoại'}
                  data-testid="mail-select-all-checkbox"
                  onCheckedChange={(checked) => handleSelectAllChange(Boolean(checked))}
                />
              )}
              <span>Đã chọn {selectedIds.length} hội thoại</span>
            </label>
            <div className="flex flex-wrap items-center gap-1">
              {onBulkRestore && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label="Chuyển về hộp thư đến các hội thoại đã chọn"
                  onClick={() => onBulkRestore(selectedIds)}
                  data-testid="mail-bulk-restore-btn"
                  className="max-md:min-h-11"
                >
                  <MailInboxIcon className="size-3.5" />
                  <span>Về hộp thư đến</span>
                </Button>
              )}
              {onBulkMarkRead && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => onBulkMarkRead(selectedIds)}
                  data-testid="mail-bulk-read-btn"
                  className="max-md:min-h-11"
                >
                  Đánh dấu đã đọc
                </Button>
              )}
              {onBulkMarkUnread && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label="Đánh dấu chưa đọc các hội thoại đã chọn"
                  onClick={() => onBulkMarkUnread(selectedIds)}
                  data-testid="mail-bulk-unread-btn"
                  className="max-md:min-h-11"
                >
                  <MailUnreadIcon className="size-3.5" />
                  <span>Chưa đọc</span>
                </Button>
              )}
              {onBulkArchive && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label="Lưu trữ các hội thoại đã chọn"
                  onClick={() => onBulkArchive(selectedIds)}
                  data-testid="mail-bulk-archive-btn"
                  className="max-md:min-h-11"
                >
                  <MailArchiveIcon className="size-3.5" />
                  <span>Lưu trữ</span>
                </Button>
              )}
              {onBulkSpam && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label="Chuyển vào thư rác các hội thoại đã chọn"
                  onClick={() => onBulkSpam(selectedIds)}
                  data-testid="mail-bulk-spam-btn"
                  className="max-md:min-h-11"
                >
                  <MailSpamIcon className="size-3.5" />
                  <span>Thư rác</span>
                </Button>
              )}
              {onBulkTrash && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-label="Chuyển vào thùng rác"
                  onClick={() => onBulkTrash(selectedIds)}
                  data-testid="mail-bulk-trash-btn"
                  className="max-md:min-h-11"
                >
                  <MailTrashIcon className="size-3.5" />
                  <span>Xóa</span>
                </Button>
              )}
            </div>
          </div>
        )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20">
        {loading && threads.length === 0 ? (
          <div role="status" data-testid="mail-thread-list-loading" className="flex flex-col gap-3 p-3">
            <span className="sr-only">Đang tải hội thoại...</span>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : threads.length === 0 ? (
          <Empty data-testid="mail-thread-list-empty">
            <EmptyHeader>
              <EmptyTitle>Không có hội thoại nào</EmptyTitle>
              <EmptyDescription>
                {searchScope === 'folder' && onSearchScopeChange
                  ? listLabels.searchScopeFolderEmpty
                  : searchQuery.trim() || quickFilter !== 'all'
                  ? 'Thử đổi từ khóa tìm kiếm hoặc bỏ bộ lọc nhanh.'
                  : 'Thư mục này hiện đang trống.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : hasRowControls ? (
          <div
            role="grid"
            aria-label="Danh sách hội thoại email"
            data-testid="mail-thread-grid"
            className="divide-y divide-border"
          >
            {threads.map((thread) => {
              const isSelected = thread.id === selectedThreadId;
              const isChecked = selectedSet.has(thread.id);

              return (
                <div
                  key={thread.id}
                  role="row"
                  aria-selected={isSelected}
                  data-testid={`mail-thread-item-${thread.id}`}
                  className={cn(
                    'group/row relative flex items-start gap-2 px-3 py-2.5 transition-colors',
                    isSelected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/50',
                  )}
                >
                  {onToggleBulkSelect && (
                    <div role="gridcell" className="pt-1">
                      <Checkbox
                        checked={isChecked}
                        aria-label={`Chọn hội thoại ${thread.subject || 'Không có tiêu đề'}`}
                        data-testid={`mail-thread-check-${thread.id}`}
                        onCheckedChange={(checked) => onToggleBulkSelect(thread.id, Boolean(checked))}
                      />
                    </div>
                  )}

                  <div role="gridcell" className="min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => onSelectThread(thread.id)}
                      onPointerEnter={(event) => {
                        if (event.pointerType === 'touch') return;
                        onThreadPrefetchStart?.(thread.id);
                      }}
                      onPointerLeave={() => {
                        onThreadPrefetchCancel?.(thread.id);
                      }}
                      onFocus={(event) => {
                        const related = event.relatedTarget as Node | null;
                        if (related && event.currentTarget.contains(related)) return;
                        onThreadPrefetchStart?.(thread.id);
                      }}
                      onBlur={(event) => {
                        const related = event.relatedTarget as Node | null;
                        if (related && event.currentTarget.contains(related)) return;
                        onThreadPrefetchCancel?.(thread.id);
                      }}
                      data-testid={`mail-thread-select-${thread.id}`}
                      className="flex w-full min-w-0 flex-col gap-1 text-left max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      <ThreadRowSummary
                        thread={thread}
                        aiEnabled={aiEnabled}
                        folderNames={rowFolderNames}
                        importantLabel={listLabels.tokenImportant}
                      />
                    </button>
                  </div>

                  {hasQuickActions && (
                    <div
                      role="gridcell"
                      data-testid={`mail-thread-quick-actions-${thread.id}`}
                      className="pointer-events-none absolute top-2 right-9 hidden items-center gap-0.5 rounded-lg border border-border bg-card/95 p-0.5 opacity-0 shadow-xs transition-opacity lg:flex lg:group-focus-within/row:pointer-events-auto lg:group-focus-within/row:opacity-100 lg:group-hover/row:pointer-events-auto lg:group-hover/row:opacity-100"
                    >
                      {(thread.unreadCount > 0 ? onBulkMarkRead : onBulkMarkUnread) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={
                            thread.unreadCount > 0
                              ? 'Đánh dấu đã đọc hội thoại'
                              : 'Đánh dấu chưa đọc hội thoại'
                          }
                          data-testid={`mail-thread-quick-read-${thread.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (thread.unreadCount > 0) onBulkMarkRead?.([thread.id]);
                            else onBulkMarkUnread?.([thread.id]);
                          }}
                        >
                          {thread.unreadCount > 0 ? (
                            <MailReadIcon className="size-3.5" />
                          ) : (
                            <MailUnreadIcon className="size-3.5" />
                          )}
                        </Button>
                      )}
                      {onToggleImportant && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={listLabels.markImportant}
                          aria-pressed={thread.isImportant}
                          data-testid={`mail-thread-quick-important-${thread.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onToggleImportant(thread.id, !thread.isImportant);
                          }}
                          className={thread.isImportant ? 'text-warning' : undefined}
                        >
                          <MailImportantIcon filled={thread.isImportant} className="size-3.5" />
                        </Button>
                      )}
                      {onBulkArchive && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Lưu trữ hội thoại"
                          data-testid={`mail-thread-quick-archive-${thread.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onBulkArchive([thread.id]);
                          }}
                        >
                          <MailArchiveIcon className="size-3.5" />
                        </Button>
                      )}
                      {onBulkTrash && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Chuyển hội thoại vào thùng rác"
                          data-testid={`mail-thread-quick-trash-${thread.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onBulkTrash([thread.id]);
                          }}
                        >
                          <MailTrashIcon className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  )}

                  {onToggleStar && (
                    <div role="gridcell" className="mt-0.5 shrink-0">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={thread.isFlagged ? 'Bỏ gắn sao hội thoại' : 'Gắn sao hội thoại'}
                        aria-pressed={thread.isFlagged}
                        data-testid={`mail-thread-star-${thread.id}`}
                        onClick={() => onToggleStar(thread.id, !thread.isFlagged)}
                        className={cn(
                          'max-md:min-h-11 max-md:min-w-11',
                          thread.isFlagged ? 'text-warning' : 'text-muted-foreground',
                        )}
                      >
                        <MailStarIcon filled={thread.isFlagged} className="size-4" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div
            role="listbox"
            aria-label="Danh sách hội thoại email"
            data-testid="mail-thread-listbox"
            className="divide-y divide-border"
          >
            {threads.map((thread) => {
              const isSelected = thread.id === selectedThreadId;
              return (
                <button
                  key={thread.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-testid={`mail-thread-item-${thread.id}`}
                  onClick={() => onSelectThread(thread.id)}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'touch') return;
                    onThreadPrefetchStart?.(thread.id);
                  }}
                  onPointerLeave={() => {
                    onThreadPrefetchCancel?.(thread.id);
                  }}
                  onFocus={(event) => {
                    const related = event.relatedTarget as Node | null;
                    if (related && event.currentTarget.contains(related)) return;
                    onThreadPrefetchStart?.(thread.id);
                  }}
                  onBlur={(event) => {
                    const related = event.relatedTarget as Node | null;
                    if (related && event.currentTarget.contains(related)) return;
                    onThreadPrefetchCancel?.(thread.id);
                  }}
                  className={cn(
                    'flex w-full min-w-0 flex-col gap-1 px-3 py-2.5 text-left transition-colors max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring',
                    isSelected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/50',
                  )}
                >
                  <ThreadRowSummary
                    thread={thread}
                    aiEnabled={aiEnabled}
                    folderNames={rowFolderNames}
                    importantLabel={listLabels.tokenImportant}
                  />
                </button>
              );
            })}
          </div>
        )}
        {hasMore && onLoadMore && (
          <div className="border-t border-border p-3 text-center">
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={loadingMore}
              onClick={onLoadMore}
              data-testid="mail-thread-load-more"
              className="w-full max-md:min-h-11"
            >
              Tải thêm hội thoại
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
