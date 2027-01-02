// SPDX-License-Identifier: AGPL-3.0-only
// Pane 1 of Ludy Mail: Mailbox switcher (personal & shared), Compose CTA, and Folder navigation rail.
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Separator } from '@ludy/ui/components/separator';
import { cn } from '@ludy/ui/lib/utils';
import { MailComposeIcon, MailFolderIcon, MailKeyboardIcon, MailPaperclipIcon } from './mail-icons.tsx';
import { MAIL_ACCOUNT_STATUS_LABELS, MAIL_FOLDER_LABELS } from './mail-utils.ts';
import type { MailAccountView, MailFolderView } from './types.ts';

export interface MailFolderRailProps {
  mailboxes: MailAccountView[];
  selectedMailboxId: string | null;
  folders: MailFolderView[];
  selectedFolderId: string | null;
  canCompose?: boolean | undefined;
  onSelectMailbox: (mailboxId: string) => void;
  onSelectFolder: (folderId: string) => void;
  onCompose: () => void;
  onOpenSettings?: (() => void) | undefined;
  onToggleShortcutsHelp?: (() => void) | undefined;
  onConnectMailbox?: (() => void) | undefined;
  onOpenAttachments?: (() => void) | undefined;
  attachmentsViewActive?: boolean | undefined;
  onSyncNow?: (() => void) | undefined;
  syncing?: boolean | undefined;
  isPinned?: boolean | undefined;
  onTogglePin?: (() => void) | undefined;
  className?: string | undefined;
}

export function MailFolderRail({
  mailboxes,
  selectedMailboxId,
  folders,
  selectedFolderId,
  canCompose = true,
  onSelectMailbox,
  onSelectFolder,
  onCompose,
  onOpenSettings,
  onToggleShortcutsHelp,
  onConnectMailbox,
  onOpenAttachments,
  attachmentsViewActive = false,
  onSyncNow,
  syncing = false,
  isPinned = false,
  onTogglePin,
  className,
}: MailFolderRailProps) {
  const sortedFolders = [...folders].sort((a, b) => a.sortOrder - b.sortOrder);

  return (
    <nav
      aria-label="Hộp thư và thư mục"
      data-testid="mail-folder-rail"
      className={cn(
        'flex h-full min-h-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground max-lg:group-data-[vy-dock-floating=true]/main:pb-20',
        className,
      )}
    >
      <div className="flex min-h-12 shrink-0 items-center border-b border-border/70 px-3 py-1.5 lg:h-12 lg:py-0">
        <Button
          type="button"
          variant="default"
          className="w-full justify-center max-md:min-h-11"
          disabled={!canCompose}
          onClick={onCompose}
          data-testid="mail-compose-btn"
        >
          <MailComposeIcon />
          <span>Soạn thư</span>
        </Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-2 pb-3 lg:group-data-[vy-dock-floating=true]/main:pb-20 lg:group-data-[vy-dock-floating=true]/main:scroll-pb-20">
        <section aria-label="Danh sách hộp thư">
          <div className="flex items-center justify-between gap-1 px-2 pb-1.5">
            <span className="text-xs font-medium text-muted-foreground">Hộp thư</span>
            <div className="flex items-center gap-0.5">
              {onSyncNow && mailboxes.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={syncing}
                  onClick={onSyncNow}
                  data-testid="mail-sync-now-btn"
                  aria-label="Đồng bộ hộp thư ngay"
                  className="max-md:min-h-11"
                >
                  {syncing ? 'Đang đồng bộ...' : 'Đồng bộ'}
                </Button>
              )}
              {onConnectMailbox && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={onConnectMailbox}
                  data-testid="mail-add-mailbox-btn"
                  aria-label="Kết nối thêm hộp thư"
                  className="max-md:min-h-11 max-md:min-w-11"
                >
                  <NavIcon name="add" className="size-3.5" />
                </Button>
              )}
            </div>
          </div>
          {mailboxes.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground" data-testid="mail-no-mailboxes">
              Chưa kết nối hộp thư nào.
            </p>
          ) : (
            <ul className="space-y-1">
              {mailboxes.map((mailbox) => {
                const isSelected = mailbox.id === selectedMailboxId;
                const needsAttention = mailbox.status === 'needs_reauth' || mailbox.status === 'suspended';
                return (
                  <li key={mailbox.id}>
                    <button
                      type="button"
                      aria-current={isSelected ? 'true' : undefined}
                      data-testid={`mail-mailbox-item-${mailbox.id}`}
                      onClick={() => onSelectMailbox(mailbox.id)}
                      className={cn(
                        'flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sidebar-ring',
                        isSelected
                          ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                          : 'text-sidebar-foreground hover:bg-sidebar-accent/70',
                      )}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span className="flex items-center gap-1.5 truncate">
                          <NavIcon name="email" className="size-3.5 text-muted-foreground" />
                          <span className="truncate">{mailbox.displayName || mailbox.emailAddress}</span>
                        </span>
                        <span className="truncate text-xs text-muted-foreground">
                          {mailbox.scope === 'shared' ? 'Hộp thư chung' : 'Cá nhân'}
                          {mailbox.status !== 'active' ? ` - ${MAIL_ACCOUNT_STATUS_LABELS[mailbox.status]}` : ''}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {needsAttention && (
                          <Badge variant="warning" aria-hidden="true" className="px-1.5">
                            !
                          </Badge>
                        )}
                        {mailbox.unreadCount > 0 && (
                          <Badge
                            variant={isSelected ? 'brand' : 'secondary'}
                            aria-label={`${mailbox.unreadCount} chưa đọc`}
                            className="tabular-nums"
                          >
                            {mailbox.unreadCount}
                          </Badge>
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <Separator />

        <section aria-label="Thư mục">
          <div className="px-2 pb-1.5 text-xs font-medium text-muted-foreground">Thư mục</div>
          <ul className="space-y-0.5">
            {sortedFolders.map((folder) => {
              const isSelected = folder.id === selectedFolderId;
              const label = folder.name.trim() || MAIL_FOLDER_LABELS[folder.kind];
              return (
                <li key={folder.id}>
                  <button
                    type="button"
                    aria-current={isSelected && !attachmentsViewActive ? 'page' : undefined}
                    data-testid={`mail-folder-item-${folder.kind}-${folder.id}`}
                    onClick={() => onSelectFolder(folder.id)}
                    className={cn(
                      'flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sidebar-ring',
                      isSelected && !attachmentsViewActive
                        ? 'bg-primary/10 font-medium text-primary'
                        : 'text-sidebar-foreground hover:bg-sidebar-accent',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {folder.kind === 'inbox' ? (
                        <NavIcon name="inbox" className="size-4" />
                      ) : (
                        <MailFolderIcon className="size-4" />
                      )}
                      <span className="truncate">{label}</span>
                    </span>
                    {folder.unreadCount > 0 && (
                      <span
                        className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground"
                        aria-label={`${folder.unreadCount} chưa đọc`}
                      >
                        {folder.unreadCount}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {onOpenAttachments && (
            <div className="mt-2 border-t border-sidebar-border/70 pt-2">
              <button
                type="button"
                aria-current={attachmentsViewActive ? 'page' : undefined}
                data-testid="mail-attachments-nav-btn"
                onClick={onOpenAttachments}
                className={cn(
                  'flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sidebar-ring',
                  attachmentsViewActive
                    ? 'bg-primary/10 font-medium text-primary'
                    : 'text-sidebar-foreground hover:bg-sidebar-accent',
                )}
              >
                <MailPaperclipIcon className="size-4 shrink-0" />
                <span className="truncate">Tệp đính kèm</span>
              </button>
            </div>
          )}
        </section>
      </div>

      <div className="flex flex-col gap-1 border-t border-sidebar-border p-2">
        {onTogglePin && (
          <Button
            type="button"
            variant={isPinned ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={isPinned}
            className="w-full justify-start max-md:min-h-11"
            onClick={onTogglePin}
            data-testid="mail-pin-rail-btn"
          >
            <NavIcon name="mail" />
            <span className="truncate">{isPinned ? 'Đã ghim lên thanh trái' : 'Ghim lên thanh trái'}</span>
          </Button>
        )}
        <div className="flex items-center justify-between gap-1">
          {onOpenSettings ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="flex-1 justify-start max-md:min-h-11"
              onClick={onOpenSettings}
              data-testid="mail-settings-btn"
            >
              <NavIcon name="settings" />
              <span>Cài đặt Mail</span>
            </Button>
          ) : (
            <span className="px-2 text-xs text-muted-foreground">Ludy Mail</span>
          )}
          {onToggleShortcutsHelp && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Phím tắt bàn phím"
              onClick={onToggleShortcutsHelp}
              data-testid="mail-shortcuts-help-btn"
              className="max-md:min-h-11 max-md:min-w-11"
            >
              <MailKeyboardIcon />
            </Button>
          )}
        </div>
      </div>
    </nav>
  );
}
