// SPDX-License-Identifier: AGPL-3.0-only
// Horizontal Documenso-style 1-level Folders bar with create/rename/delete dialogs (#7483, Slice 15b).
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { FormDialog } from '../form-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { signApi, type SignFolderSummary } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';
import { FolderIcon, FolderPlusIcon, MoreHorizontalIcon } from './sign-icons.tsx';

export interface SignFoldersBarProps {
  folders: readonly SignFolderSummary[];
  activeFolderId: string | null;
  canWrite: boolean;
  onSelectFolder: (folderId: string | null) => void;
  onFoldersChanged: () => Promise<void> | void;
  onOpenArchiveOrganizer?: (() => void) | undefined;
}

export function SignFoldersBar({
  folders,
  activeFolderId,
  canWrite,
  onSelectFolder,
  onFoldersChanged,
  onOpenArchiveOrganizer,
}: SignFoldersBarProps) {
  const t = useTranslations('sign');
  const common = useTranslations('common');

  const [formModal, setFormModal] = useState<{ mode: 'create' } | { mode: 'rename'; folder: SignFolderSummary } | null>(
    null,
  );
  const [folderName, setFolderName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SignFolderSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const createMutation = useMutation({
    mutationFn: (name: string) => signApi.createFolder({ name }),
    onSuccess: async () => {
      setFormModal(null);
      setFolderName('');
      setFormError(null);
      toast(t('folders.createdToast'));
      await onFoldersChanged();
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const renameMutation = useMutation({
    mutationFn: ({ folderId, name }: { folderId: string; name: string }) => signApi.renameFolder({ folderId, name }),
    onSuccess: async () => {
      setFormModal(null);
      setFolderName('');
      setFormError(null);
      toast(t('folders.renamedToast'));
      await onFoldersChanged();
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: (folderId: string) => signApi.deleteFolder(folderId),
    onSuccess: async (_res, folderId) => {
      if (activeFolderId === folderId) {
        onSelectFolder(null);
      }
      setDeleteTarget(null);
      setDeleteError(null);
      toast(t('folders.deletedToast'));
      await onFoldersChanged();
    },
    onError: (err) => setDeleteError(errorMessage(err)),
  });

  const openCreateModal = () => {
    setFolderName('');
    setFormError(null);
    setFormModal({ mode: 'create' });
  };

  const openRenameModal = (folder: SignFolderSummary) => {
    setFolderName(folder.name);
    setFormError(null);
    setFormModal({ mode: 'rename', folder });
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = folderName.trim();
    if (!trimmed) return;
    setFormError(null);
    if (formModal?.mode === 'rename') {
      renameMutation.mutate({ folderId: formModal.folder.id, name: trimmed });
    } else {
      createMutation.mutate(trimmed);
    }
  };

  const activeFolder = activeFolderId ? folders.find((f) => f.id === activeFolderId) ?? null : null;
  const isFormBusy = createMutation.isPending || renameMutation.isPending;

  if (folders.length === 0 && !canWrite) {
    return null;
  }

  return (
    <>
      <div className="space-y-2" data-testid="sign-folders-bar">
        {folders.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex h-11 w-full max-w-xs items-center gap-2 rounded-lg border border-dashed border-border bg-card/40 px-3 text-sm font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              data-testid="sign-create-folder-btn"
            >
              <FolderPlusIcon className="size-4 shrink-0" />
              <span className="truncate">{t('folders.createButton')}</span>
            </button>
            {canWrite && onOpenArchiveOrganizer ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-11 shrink-0 gap-1.5 max-md:min-h-11"
                onClick={onOpenArchiveOrganizer}
                data-testid="sign-open-archive-organizer-btn"
              >
                <NavIcon name="projects" className="size-4 shrink-0" />
                <span>{t('archiveOrganizer.openButton')}</span>
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
            {folders.map((folder) => {
              const isActive = activeFolderId === folder.id;
              return (
                <div
                  key={folder.id}
                  className={cn(
                    'flex h-11 shrink-0 min-w-[160px] max-w-[220px] items-center rounded-lg border transition-colors',
                    isActive
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-card hover:bg-muted/40',
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={isActive}
                    aria-label={t('folders.countAria', {
                      name: folder.name,
                      count: String(folder.envelopeCount),
                    })}
                    onClick={() => onSelectFolder(isActive ? null : folder.id)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                    data-testid={`sign-folder-tile-${folder.id}`}
                  >
                    <FolderIcon className={cn('size-4 shrink-0', isActive ? 'text-primary' : 'text-muted-foreground')} />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                      {folder.name}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {folder.envelopeCount}
                    </span>
                  </button>
                  {canWrite ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        className="inline-flex h-full w-8 shrink-0 items-center justify-center rounded-r-lg text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-w-11"
                        aria-label={t('folders.menuLabel', { name: folder.name })}
                        onClick={(event) => event.stopPropagation()}
                        data-testid={`sign-folder-menu-${folder.id}`}
                      >
                        <MoreHorizontalIcon className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-auto min-w-36">
                        <DropdownMenuItem
                          onClick={() => openRenameModal(folder)}
                          data-testid={`sign-folder-rename-${folder.id}`}
                        >
                          {t('folders.renameAction')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTarget(folder);
                          }}
                          data-testid={`sign-folder-delete-${folder.id}`}
                        >
                          {t('folders.deleteAction')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              );
            })}
            {canWrite ? (
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-dashed border-border px-3 text-sm font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                data-testid="sign-create-folder-btn"
              >
                <FolderPlusIcon className="size-4 shrink-0" />
                <span>{t('folders.createButton')}</span>
              </button>
            ) : null}
            {canWrite && onOpenArchiveOrganizer ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-11 shrink-0 gap-1.5 max-md:min-h-11"
                onClick={onOpenArchiveOrganizer}
                data-testid="sign-open-archive-organizer-btn"
              >
                <NavIcon name="projects" className="size-4 shrink-0" />
                <span>{t('archiveOrganizer.openButton')}</span>
              </Button>
            ) : null}
          </div>
        )}

        {activeFolder ? (
          <div
            className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
            data-testid="sign-folder-breadcrumb"
          >
            <span>{t('folders.breadcrumbRoot')}</span>
            <span aria-hidden="true">/</span>
            <span className="font-medium text-foreground">{activeFolder.name}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="max-md:min-h-11"
              onClick={() => onSelectFolder(null)}
              data-testid="sign-clear-folder-filter-btn"
            >
              {t('folders.clearFilter')}
            </Button>
          </div>
        ) : null}
      </div>

      {formModal ? (
        <FormDialog
          testId="sign-folder-form-dialog"
          title={formModal.mode === 'rename' ? t('folders.renameTitle') : t('folders.createTitle')}
          description={formModal.mode === 'rename' ? t('folders.renameDescription') : t('folders.createDescription')}
          busy={isFormBusy}
          submitDisabled={folderName.trim().length === 0}
          dirty={
            formModal.mode === 'rename'
              ? folderName.trim() !== formModal.folder.name
              : folderName.trim().length > 0
          }
          submitLabel={formModal.mode === 'rename' ? t('folders.renameAction') : t('folders.createButton')}
          submitTestId="sign-folder-form-submit-btn"
          onClose={() => {
            if (!isFormBusy) setFormModal(null);
          }}
          onSubmit={handleFormSubmit}
        >
          {formError ? <ErrorText>{formError}</ErrorText> : null}
          <div className="space-y-1.5">
            <Label htmlFor="sign-folder-name-input">{t('folders.nameLabel')}</Label>
            <Input
              id="sign-folder-name-input"
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder={t('folders.namePlaceholder')}
              maxLength={80}
              autoFocus
              required
              data-testid="sign-folder-name-input"
            />
          </div>
        </FormDialog>
      ) : null}

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next && !deleteMutation.isPending) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent
          className="sm:max-w-md"
          closeLabel={common('close')}
          data-testid="sign-folder-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {deleteTarget ? t('folders.deleteTitle', { name: deleteTarget.name }) : ''}
            </DialogTitle>
            <DialogDescription>{t('folders.deleteDescription')}</DialogDescription>
          </DialogHeader>
          {deleteError ? <ErrorText>{deleteError}</ErrorText> : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deleteMutation.isPending}
              onClick={() => {
                setDeleteTarget(null);
                setDeleteError(null);
              }}
            >
              {common('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={deleteMutation.isPending}
              onClick={() => {
                if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
              }}
              data-testid="sign-folder-delete-confirm-btn"
            >
              {t('folders.deleteConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
