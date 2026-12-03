// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Client Portal tab ("Cổng khách hàng" / "Client Portal", Refs #5893, ADR-0062).
// Allows project writers to create/rotate/revoke capability links and curate the strict per-task allowlist.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_EXPIRY_DAYS_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_MIN,
  PROJECT_PORTAL_LABEL_MAX,
  PROJECT_PORTAL_TASK_SUMMARY_MAX,
  PROJECT_PORTAL_TASK_TITLE_MAX,
  vietnamToday,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalTaskItem,
  type ProjectStatus,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { copyText } from '../lib/minutes-link.ts';
import { portalShareUrl } from '../lib/project-portal.ts';
import { toast } from '../lib/toast.ts';

function linkStateVariant(state: ProjectPortalLinkItem['state']): 'default' | 'secondary' | 'destructive' {
  if (state === 'live') return 'default';
  if (state === 'revoked') return 'destructive';
  return 'secondary';
}

export function ProjectPortalPanelView({
  projectId,
  projectStatus,
  data,
  isPending,
  error,
  tasks,
  onRefresh,
}: {
  projectId: string;
  projectStatus: ProjectStatus;
  data: ProjectPortalLinkListResult | undefined;
  isPending: boolean;
  error: unknown;
  tasks: readonly ProjectTaskCard[];
  onRefresh?: () => void;
}) {
  const t = useTranslations('projects.portal.admin');
  const tc = useTranslations('common');
  const tStatus = useTranslations('tasks.status');
  const f = useFormat();
  const queryClient = useQueryClient();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newExpiryDays, setNewExpiryDays] = useState(String(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT));
  const [newShowDueDate, setNewShowDueDate] = useState(true);

  const [tokenDialog, setTokenDialog] = useState<{ label: string; url: string; rotated: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const tokenFieldRef = useRef<HTMLInputElement | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<ProjectPortalLinkItem | null>(null);
  const [rotateTarget, setRotateTarget] = useState<ProjectPortalLinkItem | null>(null);

  const [addTaskId, setAddTaskId] = useState('');
  const [addClientTitle, setAddClientTitle] = useState('');
  const [addClientSummary, setAddClientSummary] = useState('');

  const [editingPortalTask, setEditingPortalTask] = useState<ProjectPortalTaskItem | null>(null);
  const [editClientTitle, setEditClientTitle] = useState('');
  const [editClientSummary, setEditClientSummary] = useState('');

  const links = data?.links ?? [];
  // Tasks that came from a meeting: shown to the client only under a title written for the client, so the forms say so instead of showing the task's own title (#6123).
  const clientTitleRequired = new Set(data?.clientTitleRequiredTaskIds ?? []);
  const activeLink = useMemo(
    () => links.find((l) => l.id === selectedLinkId) ?? links[0] ?? null,
    [links, selectedLinkId],
  );
  const canWrite = Boolean(data?.canWrite) && projectStatus !== 'archived';

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: orpc.projects.portal.linkList.queryOptions({ input: { projectId } }).queryKey,
    });
    onRefresh?.();
  };

  const createLink = useMutation(
    orpc.projects.portal.linkCreate.mutationOptions({
      onSuccess: (res) => {
        invalidate();
        setSelectedLinkId(res.link.id);
        setCreateOpen(false);
        setNewLabel('');
        setNewExpiryDays(String(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT));
        setNewShowDueDate(true);
        setCopied(false);
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setTokenDialog({ label: res.link.label, url: portalShareUrl(origin, res.portalPath), rotated: false });
      },
    }),
  );

  const updateLink = useMutation(
    orpc.projects.portal.linkUpdate.mutationOptions({
      onSuccess: () => {
        invalidate();
        toast(t('updatedToast'), 'success');
      },
    }),
  );

  const rotateLink = useMutation(
    orpc.projects.portal.linkRotate.mutationOptions({
      onSuccess: (res) => {
        invalidate();
        setRotateTarget(null);
        setCopied(false);
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setTokenDialog({ label: res.link.label, url: portalShareUrl(origin, res.portalPath), rotated: true });
      },
    }),
  );

  const revokeLink = useMutation(
    orpc.projects.portal.linkRevoke.mutationOptions({
      onSuccess: () => {
        invalidate();
        setRevokeTarget(null);
        toast(t('revokedToast'), 'success');
      },
    }),
  );

  const addTask = useMutation(
    orpc.projects.portal.taskAdd.mutationOptions({
      onSuccess: () => {
        invalidate();
        setAddTaskId('');
        setAddClientTitle('');
        setAddClientSummary('');
        toast(t('taskAddedToast'), 'success');
      },
    }),
  );

  const updateTask = useMutation(
    orpc.projects.portal.taskUpdate.mutationOptions({
      onSuccess: () => {
        invalidate();
        setEditingPortalTask(null);
        toast(t('taskUpdatedToast'), 'success');
      },
    }),
  );

  const removeTask = useMutation(
    orpc.projects.portal.taskRemove.mutationOptions({
      onSuccess: () => {
        invalidate();
        toast(t('taskRemovedToast'), 'success');
      },
    }),
  );

  const reorderTasks = useMutation(
    orpc.projects.portal.taskReorder.mutationOptions({
      onSuccess: () => {
        invalidate();
      },
    }),
  );

  const availableTasks = useMemo(() => {
    if (!activeLink) return tasks;
    const allowlisted = new Set(activeLink.tasks.map((pt) => pt.taskId));
    return tasks.filter((task) => !allowlisted.has(task.id));
  }, [activeLink, tasks]);

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newLabel.trim();
    if (!trimmed) return;
    const parsedDays = Number.parseInt(newExpiryDays, 10);
    const expiresInDays = Number.isFinite(parsedDays)
      ? Math.min(PROJECT_PORTAL_EXPIRY_DAYS_MAX, Math.max(PROJECT_PORTAL_EXPIRY_DAYS_MIN, parsedDays))
      : PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT;
    createLink.mutate({
      projectId,
      label: trimmed,
      expiresInDays,
      showDueDate: newShowDueDate,
      allowClientFeedback: false,
    });
  };

  const handleAddTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!activeLink || !addTaskId) return;
    addTask.mutate({
      portalLinkId: activeLink.id,
      taskId: addTaskId,
      clientTitle: addClientTitle.trim() ? addClientTitle.trim() : null,
      clientSummary: addClientSummary.trim() ? addClientSummary.trim() : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleMoveTask = (index: number, direction: -1 | 1) => {
    if (!activeLink) return;
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= activeLink.tasks.length) return;
    const ids = activeLink.tasks.map((pt) => pt.id);
    const [moved] = ids.splice(index, 1);
    if (!moved) return;
    ids.splice(nextIndex, 0, moved);
    reorderTasks.mutate({
      portalLinkId: activeLink.id,
      portalTaskIds: ids,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleCopyToken = async () => {
    if (!tokenDialog) return;
    const ok = await copyText(tokenDialog.url, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
      execCopy: () => {
        const input = tokenFieldRef.current;
        if (!input || typeof document === 'undefined') return false;
        input.focus();
        input.select();
        return document.execCommand('copy');
      },
    });
    if (ok) {
      setCopied(true);
      toast(t('copiedToast'), 'success');
    }
  };

  const mutationError =
    createLink.error ??
    updateLink.error ??
    rotateLink.error ??
    revokeLink.error ??
    addTask.error ??
    updateTask.error ??
    removeTask.error ??
    reorderTasks.error;

  return (
    <div className="space-y-4" data-testid="project-portal-panel">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {canWrite && (
          <Button
            type="button"
            className="min-h-11 shrink-0"
            data-testid="portal-create-link-btn"
            onClick={() => setCreateOpen(true)}
          >
            <ProjectIcon name="plus" className="mr-1.5 size-4" />
            {t('createBtn')}
          </Button>
        )}
      </div>

      {Boolean(error) && <ErrorText>{errorMessage(error)}</ErrorText>}
      {Boolean(mutationError) && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {isPending ? (
        <ListSkeleton rows={3} />
      ) : links.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_1fr]">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">{t('linksListTitle')}</CardTitle>
              <CardDescription className="text-xs">{t('linksListHint')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {links.map((link) => {
                const selected = activeLink?.id === link.id;
                return (
                  <button
                    key={link.id}
                    type="button"
                    data-testid={`portal-link-item-${link.id}`}
                    onClick={() => {
                      setSelectedLinkId(link.id);
                      setAddTaskId('');
                      setAddClientTitle('');
                      setAddClientSummary('');
                    }}
                    className={`flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors ${
                      selected
                        ? 'border-primary bg-accent/40'
                        : 'border-border bg-card hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="break-words text-sm font-medium text-foreground">{link.label}</span>
                      <Badge variant={linkStateVariant(link.state)}>{t(`states.${link.state}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>{t('taskCount', { count: link.tasks.length })}</span>
                      <span>{t('expiresShort', { date: formatDay(link.expiresAt) })}</span>
                    </div>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {activeLink && (
            <div className="space-y-4">
              <Card data-testid="portal-link-detail-card">
                <CardHeader className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{activeLink.label}</CardTitle>
                        <Badge variant={linkStateVariant(activeLink.state)}>
                          {t(`states.${activeLink.state}`)}
                        </Badge>
                      </div>
                      <CardDescription className="text-xs">
                        {t('linkMeta', {
                          creator: activeLink.createdByName ?? t('unknownCreator'),
                          expires: formatDay(activeLink.expiresAt),
                        })}
                      </CardDescription>
                    </div>
                    {activeLink.canManage && activeLink.state !== 'revoked' && (
                      <div className="flex flex-wrap items-center gap-2">
                        {canWrite && (
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            data-testid="portal-rotate-btn"
                            disabled={rotateLink.isPending}
                            onClick={() => setRotateTarget(activeLink)}
                          >
                            <ProjectIcon name="repeat" className="mr-1.5 size-4" />
                            {t('rotateBtn')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="destructive"
                          className="min-h-11"
                          data-testid="portal-revoke-btn"
                          disabled={revokeLink.isPending}
                          onClick={() => setRevokeTarget(activeLink)}
                        >
                          <ProjectIcon name="unlink" className="mr-1.5 size-4" />
                          {t('revokeBtn')}
                        </Button>
                      </div>
                    )}
                  </div>
                  <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {t('tokenNotStoredHint')}
                  </p>
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                    <Checkbox
                      data-testid="portal-show-due-toggle"
                      checked={activeLink.showDueDate}
                      disabled={!canWrite || !activeLink.canManage || activeLink.state === 'revoked' || updateLink.isPending}
                      onCheckedChange={(checked) => {
                        updateLink.mutate({
                          portalLinkId: activeLink.id,
                          showDueDate: checked === true,
                          idempotencyKey: crypto.randomUUID(),
                        });
                      }}
                    />
                    <span>{t('showDueDateLabel')}</span>
                  </label>
                </CardHeader>
              </Card>

              <Card data-testid="portal-allowlist-card">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm">{t('allowlistTitle')}</CardTitle>
                  <CardDescription className="text-xs">{t('allowlistHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {canWrite && activeLink.canManage && activeLink.state !== 'revoked' && (
                    <form onSubmit={handleAddTaskSubmit} className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-add-task-select">{t('selectTaskLabel')}</Label>
                        <NativeSelect
                          id="portal-add-task-select"
                          data-testid="portal-add-task-select"
                          value={addTaskId}
                          onChange={(e) => setAddTaskId(e.target.value)}
                          className="w-full [&>select]:min-h-11"
                        >
                          <NativeSelectOption value="">{t('selectTaskPlaceholder')}</NativeSelectOption>
                          {availableTasks.map((task) => (
                            <NativeSelectOption key={task.id} value={task.id}>
                              {task.title}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-add-client-title">{t('clientTitleLabel')}</Label>
                          <Input
                            id="portal-add-client-title"
                            data-testid="portal-add-client-title"
                            value={addClientTitle}
                            maxLength={PROJECT_PORTAL_TASK_TITLE_MAX}
                            placeholder={t('clientTitlePlaceholder')}
                            aria-describedby="portal-add-client-sees"
                            onChange={(e) => setAddClientTitle(e.target.value)}
                            className="min-h-11"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-add-client-summary">{t('clientSummaryLabel')}</Label>
                          <Input
                            id="portal-add-client-summary"
                            data-testid="portal-add-client-summary"
                            value={addClientSummary}
                            maxLength={PROJECT_PORTAL_TASK_SUMMARY_MAX}
                            placeholder={t('clientSummaryPlaceholder')}
                            onChange={(e) => setAddClientSummary(e.target.value)}
                            className="min-h-11"
                          />
                        </div>
                      </div>
                      {/* What the client will read, word for word: the title typed for the client, else the task's own (a title copied from elsewhere cannot be told by its provenance, so the person sees it, #6123). */}
                      <p id="portal-add-client-sees" className="text-xs text-foreground/80 empty:hidden" data-testid="portal-add-client-sees">
                        {addClientTitle.trim()
                          ? t('clientSeesTitle', { title: addClientTitle.trim() })
                          : addTaskId && clientTitleRequired.has(addTaskId)
                            ? t('clientTitleRequiredNote')
                            : availableTasks.find((task) => task.id === addTaskId)?.title
                              ? t('clientSeesTitle', { title: availableTasks.find((task) => task.id === addTaskId)?.title ?? '' })
                              : ''}
                      </p>
                      <Button
                        type="submit"
                        className="min-h-11"
                        data-testid="portal-add-task-btn"
                        disabled={!addTaskId || addTask.isPending}
                      >
                        <ProjectIcon name="plus" className="mr-1.5 size-4" />
                        {t('addTaskBtn')}
                      </Button>
                    </form>
                  )}

                  {activeLink.tasks.length === 0 ? (
                    <p className="py-4 text-center text-sm text-muted-foreground" data-testid="portal-allowlist-empty">
                      {t('allowlistEmpty')}
                    </p>
                  ) : (
                    <div className="space-y-2.5" data-testid="portal-allowlist-items">
                      {activeLink.tasks.map((pt, index) => (
                        <div
                          key={pt.id}
                          data-testid={`portal-allowlist-row-${pt.id}`}
                          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="break-words text-sm font-medium text-foreground">
                                {pt.clientTitle ?? pt.taskTitle ?? t('hiddenTaskLabel')}
                              </span>
                              {pt.taskStatus && <Badge variant="outline">{tStatus(pt.taskStatus)}</Badge>}
                              {pt.hiddenByLegalEntity && (
                                <Badge variant="secondary">{t('hiddenTaskBadge')}</Badge>
                              )}
                            </div>
                            {pt.clientTitle && pt.taskTitle && (
                              <p className="text-xs text-muted-foreground">
                                {t('internalTitleRef', { title: pt.taskTitle })}
                              </p>
                            )}
                            {pt.clientSummary && (
                              <p className="break-words whitespace-pre-line text-xs text-muted-foreground">
                                {pt.clientSummary}
                              </p>
                            )}
                            {activeLink.showDueDate && pt.taskDue && (
                              <p className="text-xs text-muted-foreground">
                                {t('dueLabel', { date: formatDay(pt.taskDue) })}
                              </p>
                            )}
                          </div>

                          {canWrite && activeLink.canManage && activeLink.state !== 'revoked' && (
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 min-w-11"
                                aria-label={t('moveUp')}
                                data-testid={`portal-task-up-${pt.id}`}
                                disabled={index === 0 || reorderTasks.isPending}
                                onClick={() => handleMoveTask(index, -1)}
                              >
                                <ProjectIcon name="arrowUp" className="size-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 min-w-11"
                                aria-label={t('moveDown')}
                                data-testid={`portal-task-down-${pt.id}`}
                                disabled={index === activeLink.tasks.length - 1 || reorderTasks.isPending}
                                onClick={() => handleMoveTask(index, 1)}
                              >
                                <ProjectIcon name="arrowDown" className="size-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11"
                                data-testid={`portal-task-edit-${pt.id}`}
                                onClick={() => {
                                  setEditingPortalTask(pt);
                                  setEditClientTitle(pt.clientTitle ?? '');
                                  setEditClientSummary(pt.clientSummary ?? '');
                                }}
                              >
                                <ProjectIcon name="edit" className="mr-1 size-4" />
                                {t('editTaskBtn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 text-destructive"
                                data-testid={`portal-task-remove-${pt.id}`}
                                disabled={removeTask.isPending}
                                onClick={() =>
                                  removeTask.mutate({
                                    portalTaskId: pt.id,
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                              >
                                <ProjectIcon name="remove" className="mr-1 size-4" />
                                {t('removeTaskBtn')}
                              </Button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('createDialogTitle')}</DialogTitle>
            <DialogDescription>{t('createDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="portal-create-label">{t('labelField')}</Label>
              <Input
                id="portal-create-label"
                data-testid="portal-create-label"
                value={newLabel}
                maxLength={PROJECT_PORTAL_LABEL_MAX}
                required
                placeholder={t('labelPlaceholder')}
                onChange={(e) => setNewLabel(e.target.value)}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="portal-create-expiry">{t('expiryDaysField')}</Label>
              <Input
                id="portal-create-expiry"
                data-testid="portal-create-expiry"
                type="number"
                min={PROJECT_PORTAL_EXPIRY_DAYS_MIN}
                max={PROJECT_PORTAL_EXPIRY_DAYS_MAX}
                value={newExpiryDays}
                onChange={(e) => setNewExpiryDays(e.target.value)}
                className="min-h-11"
              />
            </div>
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                checked={newShowDueDate}
                onCheckedChange={(checked) => setNewShowDueDate(checked === true)}
              />
              <span>{t('showDueDateLabel')}</span>
            </label>
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setCreateOpen(false)}>
                {tc('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" disabled={createLink.isPending || !newLabel.trim()}>
                {t('createSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={tokenDialog !== null} onOpenChange={(open) => !open && setTokenDialog(null)}>
        <DialogContent closeLabel={tc('close')} data-testid="portal-one-time-token-dialog">
          <DialogHeader>
            <DialogTitle>
              {tokenDialog?.rotated ? t('tokenDialogRotatedTitle') : t('tokenDialogCreatedTitle')}
            </DialogTitle>
            <DialogDescription>{t('tokenDialogWarning')}</DialogDescription>
          </DialogHeader>
          {tokenDialog && (
            <div className="space-y-3">
              <p className="text-xs font-medium text-muted-foreground">{tokenDialog.label}</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  ref={tokenFieldRef}
                  readOnly
                  value={tokenDialog.url}
                  data-testid="portal-one-time-url"
                  className="min-h-11 font-mono text-xs"
                />
                <Button
                  type="button"
                  className="min-h-11 shrink-0"
                  data-testid="portal-copy-url-btn"
                  onClick={() => void handleCopyToken()}
                >
                  <ProjectIcon name={copied ? 'check' : 'template'} className="mr-1.5 size-4" />
                  {copied ? t('copiedBtn') : t('copyBtn')}
                </Button>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setTokenDialog(null)}>
              {tc('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editingPortalTask !== null} onOpenChange={(open) => !open && setEditingPortalTask(null)}>
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('editDialogTitle')}</DialogTitle>
            <DialogDescription>{t('editDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!editingPortalTask) return;
              updateTask.mutate({
                portalTaskId: editingPortalTask.id,
                clientTitle: editClientTitle.trim() ? editClientTitle.trim() : null,
                clientSummary: editClientSummary.trim() ? editClientSummary.trim() : null,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <Label htmlFor="portal-edit-client-title">{t('clientTitleLabel')}</Label>
              <Input
                id="portal-edit-client-title"
                value={editClientTitle}
                maxLength={PROJECT_PORTAL_TASK_TITLE_MAX}
                placeholder={editingPortalTask?.taskTitle ?? t('clientTitlePlaceholder')}
                aria-describedby="portal-edit-client-sees"
                onChange={(e) => setEditClientTitle(e.target.value)}
                className="min-h-11"
              />
              <p id="portal-edit-client-sees" className="text-xs text-foreground/80 empty:hidden" data-testid="portal-edit-client-sees">
                {editClientTitle.trim()
                  ? t('clientSeesTitle', { title: editClientTitle.trim() })
                  : editingPortalTask && clientTitleRequired.has(editingPortalTask.taskId)
                    ? t('clientTitleRequiredNote')
                    : editingPortalTask?.taskTitle
                      ? t('clientSeesTitle', { title: editingPortalTask.taskTitle })
                      : ''}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="portal-edit-client-summary">{t('clientSummaryLabel')}</Label>
              <Textarea
                id="portal-edit-client-summary"
                value={editClientSummary}
                maxLength={PROJECT_PORTAL_TASK_SUMMARY_MAX}
                rows={4}
                placeholder={t('clientSummaryPlaceholder')}
                onChange={(e) => setEditClientSummary(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setEditingPortalTask(null)}
              >
                {tc('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" disabled={updateTask.isPending}>
                {t('saveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={rotateTarget !== null}
        onOpenChange={(open) => !open && setRotateTarget(null)}
        title={t('rotateConfirmTitle')}
        description={t('rotateConfirmBody', { label: rotateTarget?.label ?? '' })}
        confirm={t('rotateBtn')}
        onConfirm={() => {
          if (!rotateTarget) return;
          rotateLink.mutate({
            portalLinkId: rotateTarget.id,
          });
        }}
      />

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        title={t('revokeConfirmTitle')}
        description={t('revokeConfirmBody', { label: revokeTarget?.label ?? '' })}
        confirm={t('revokeBtn')}
        destructive
        onConfirm={() => {
          if (!revokeTarget) return;
          revokeLink.mutate({
            portalLinkId: revokeTarget.id,
            idempotencyKey: crypto.randomUUID(),
          });
        }}
      />
    </div>
  );
}

export function ProjectPortalPanel({
  projectId,
  projectStatus,
  tasks,
}: {
  projectId: string;
  projectStatus: ProjectStatus;
  tasks: readonly ProjectTaskCard[];
}) {
  const query = useQuery(orpc.projects.portal.linkList.queryOptions({ input: { projectId } }));
  return (
    <ProjectPortalPanelView
      projectId={projectId}
      projectStatus={projectStatus}
      data={query.data}
      isPending={query.isPending}
      error={query.error}
      tasks={tasks}
      onRefresh={() => void query.refetch()}
    />
  );
}
