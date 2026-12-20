// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding SOP Packs manager and live completion progress tracker (Wave 34D Slice 2, Refs #10692).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SOP_ONBOARDING_PACK_DESC_MAX,
  SOP_ONBOARDING_PACK_ITEMS_MAX,
  SOP_ONBOARDING_PACK_ROLE_MAX,
  SOP_ONBOARDING_PACK_TITLE_MAX,
  type NoteSummary,
  type SopOnboardingPackItemInput,
  type SopOnboardingPackProgress,
  type SopOnboardingPackSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface OnboardingPackMemberOption {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
}

export interface SopOnboardingPacksPanelProps {
  slug: string;
  role: string | undefined;
  activeOrgSops: readonly NoteSummary[];
  /** Extension slot mounted in the header for Wave 34D Slice 3 freshness advisories. */
  advisorSlot?: ReactNode | undefined;
  packsOverride?: readonly SopOnboardingPackSummary[] | undefined;
  progressOverride?: SopOnboardingPackProgress | null | undefined;
  membersOverride?: readonly OnboardingPackMemberOption[] | undefined;
}

interface PackMutationContext {
  originOrg: string;
  originEpoch: number;
}

interface DraftPackItem {
  noteId: string;
  required: boolean;
}

function progressPercent(done: number, total: number): number {
  if (total <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function eligibleActiveOrgSops(notes: readonly NoteSummary[]): NoteSummary[] {
  return notes
    .filter(
      (n) =>
        n.visibility === 'org' &&
        n.archivedAt === null &&
        n.deletedAt === null &&
        n.docKind === 'sop' &&
        n.sopStatus === 'active',
    )
    .sort((a, b) => a.title.localeCompare(b.title));
}

export function SopOnboardingPacksPanel({
  slug,
  role,
  activeOrgSops,
  advisorSlot,
  packsOverride,
  progressOverride,
  membersOverride,
}: SopOnboardingPacksPanelProps) {
  const t = useTranslations('notes.onboardingPacks');
  const f = useFormat();
  const queryClient = useQueryClient();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const api = useMemo(() => clientForOrg(slug), [slug]);
  const keepOrgPreviousData = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug),
    [queryClient, slug],
  );

  const isManager = role === 'owner' || role === 'admin';
  const canRead = role !== undefined && role !== 'viewer';

  const includeInactiveId = useId();
  const titleId = useId();
  const roleLabelId = useId();
  const descId = useId();
  const activeToggleId = useId();
  const dueOnId = useId();

  const [includeInactive, setIncludeInactive] = useState(false);
  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);

  // Create / Edit dialog state.
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingPack, setEditingPack] = useState<SopOnboardingPackSummary | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftRoleLabel, setDraftRoleLabel] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [draftActive, setDraftActive] = useState(true);
  const [draftItems, setDraftItems] = useState<DraftPackItem[]>([]);
  const [draftItemsDirty, setDraftItemsDirty] = useState(false);

  // Delete dialog state.
  const [deleteTarget, setDeleteTarget] = useState<SopOnboardingPackSummary | null>(null);

  // Assignment state for selected pack.
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [dueOnDraft, setDueOnDraft] = useState('');

  const packsQuery = useQuery({
    ...orpc.notes.onboardingPacks.list.queryOptions({
      input: { includeInactive: isManager ? includeInactive : false },
    }),
    enabled: packsOverride === undefined && canRead,
    placeholderData: keepOrgPreviousData,
  });

  const packs = packsOverride ?? packsQuery.data ?? [];

  const resolvedPackId = useMemo(() => {
    if (selectedPackId && packs.some((p) => p.id === selectedPackId)) {
      return selectedPackId;
    }
    return packs[0]?.id ?? null;
  }, [packs, selectedPackId]);

  const selectedPack = useMemo(
    () => packs.find((p) => p.id === resolvedPackId) ?? null,
    [packs, resolvedPackId],
  );

  const progressQuery = useQuery({
    ...orpc.notes.onboardingPacks.progress.queryOptions({
      input: { packId: resolvedPackId ?? '' },
    }),
    enabled: progressOverride === undefined && canRead && Boolean(resolvedPackId),
  });

  const progress =
    progressOverride !== undefined
      ? progressOverride
      : progressQuery.data?.pack.id === resolvedPackId
        ? progressQuery.data
        : null;

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: membersOverride === undefined && isManager,
  });

  const assignableMembers = useMemo<readonly OnboardingPackMemberOption[]>(() => {
    const raw = membersOverride ?? orgQuery.data?.members ?? [];
    return raw.filter((m) => m.role !== 'viewer');
  }, [membersOverride, orgQuery.data?.members]);

  const sopCandidates = useMemo(() => eligibleActiveOrgSops(activeOrgSops), [activeOrgSops]);

  const editorSopOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ id: string; title: string; inactive: boolean }> = [];
    for (const sop of sopCandidates) {
      seen.add(sop.id);
      options.push({ id: sop.id, title: sop.title, inactive: false });
    }
    if (editingPack) {
      for (const item of editingPack.items) {
        if (!seen.has(item.noteId)) {
          seen.add(item.noteId);
          options.push({ id: item.noteId, title: item.title, inactive: true });
        }
      }
    }
    return options;
  }, [sopCandidates, editingPack]);

  useEffect(() => {
    setSelectedMemberIds([]);
    setDueOnDraft('');
  }, [resolvedPackId, slug]);

  useEffect(() => {
    setEditorOpen(false);
    setDeleteTarget(null);
  }, [slug]);

  const captureContext = (): PackMutationContext => ({
    originOrg: slug,
    originEpoch: getCacheEpoch(queryClient),
  });

  const isFreshContext = (ctx: PackMutationContext | undefined): boolean =>
    Boolean(ctx) &&
    isSameOrgContext(ctx!.originOrg, activeSlugRef) &&
    getCacheEpoch(queryClient) === ctx!.originEpoch;

  const invalidatePacks = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.notes.onboardingPacks.key() });
  };

  const createPack = useMutation({
    mutationFn: async () => {
      const items: SopOnboardingPackItemInput[] = draftItems
        .slice(0, SOP_ONBOARDING_PACK_ITEMS_MAX)
        .map((item) => ({ noteId: item.noteId, required: item.required }));
      return api.notes.onboardingPacks.create({
        title: draftTitle.trim(),
        roleLabel: draftRoleLabel.trim() ? draftRoleLabel.trim() : null,
        description: draftDescription.trim() ? draftDescription.trim() : null,
        active: draftActive,
        items,
      });
    },
    onMutate: () => captureContext(),
    onSuccess: (res, _vars, ctx) => {
      if (!isFreshContext(ctx)) return;
      invalidatePacks();
      setSelectedPackId(res.pack.id);
      setEditorOpen(false);
      toast(t('createdToast'), 'success');
    },
  });

  const updatePack = useMutation({
    mutationFn: async (packId: string) => {
      const itemsPayload: SopOnboardingPackItemInput[] | undefined = draftItemsDirty
        ? draftItems
            .slice(0, SOP_ONBOARDING_PACK_ITEMS_MAX)
            .map((item) => ({ noteId: item.noteId, required: item.required }))
        : undefined;
      return api.notes.onboardingPacks.update({
        packId,
        title: draftTitle.trim(),
        roleLabel: draftRoleLabel.trim() ? draftRoleLabel.trim() : null,
        description: draftDescription.trim() ? draftDescription.trim() : null,
        active: draftActive,
        ...(itemsPayload !== undefined ? { items: itemsPayload } : {}),
      });
    },
    onMutate: () => captureContext(),
    onSuccess: (_res, _vars, ctx) => {
      if (!isFreshContext(ctx)) return;
      invalidatePacks();
      setEditorOpen(false);
      toast(t('updatedToast'), 'success');
    },
  });

  const deletePack = useMutation({
    mutationFn: async (packId: string) => api.notes.onboardingPacks.delete({ packId }),
    onMutate: () => captureContext(),
    onSuccess: (res, _vars, ctx) => {
      if (!isFreshContext(ctx)) return;
      invalidatePacks();
      if (selectedPackId === res.packId) setSelectedPackId(null);
      setDeleteTarget(null);
      toast(t('deletedToast'), 'success');
    },
  });

  const assignMembers = useMutation({
    mutationFn: async (packId: string) =>
      api.notes.onboardingPacks.assign({
        packId,
        assigneeUserIds: selectedMemberIds,
        dueOn: dueOnDraft.trim() ? dueOnDraft.trim() : null,
      }),
    onMutate: () => captureContext(),
    onSuccess: (_res, _vars, ctx) => {
      if (!isFreshContext(ctx)) return;
      invalidatePacks();
      setSelectedMemberIds([]);
      setDueOnDraft('');
      toast(t('assignedToast'), 'success');
    },
  });

  const unassignMember = useMutation({
    mutationFn: async (vars: { packId: string; assigneeUserId: string }) =>
      api.notes.onboardingPacks.unassign(vars),
    onMutate: () => captureContext(),
    onSuccess: (_res, _vars, ctx) => {
      if (!isFreshContext(ctx)) return;
      invalidatePacks();
      toast(t('unassignedToast'), 'success');
    },
  });

  if (!canRead) return null;

  const openCreateDialog = () => {
    createPack.reset();
    updatePack.reset();
    setEditingPack(null);
    setDraftTitle('');
    setDraftRoleLabel('');
    setDraftDescription('');
    setDraftActive(true);
    setDraftItems([]);
    setDraftItemsDirty(false);
    setEditorOpen(true);
  };

  const openEditDialog = (pack: SopOnboardingPackSummary) => {
    createPack.reset();
    updatePack.reset();
    setEditingPack(pack);
    setDraftTitle(pack.title);
    setDraftRoleLabel(pack.roleLabel ?? '');
    setDraftDescription(pack.description ?? '');
    setDraftActive(pack.active);
    setDraftItems(pack.items.map((item) => ({ noteId: item.noteId, required: item.required })));
    setDraftItemsDirty(false);
    setEditorOpen(true);
  };

  const toggleDraftSop = (noteId: string, checked: boolean) => {
    setDraftItemsDirty(true);
    setDraftItems((prev) => {
      if (!checked) return prev.filter((item) => item.noteId !== noteId);
      if (prev.some((item) => item.noteId === noteId)) return prev;
      if (prev.length >= SOP_ONBOARDING_PACK_ITEMS_MAX) return prev;
      return [...prev, { noteId, required: true }];
    });
  };

  const toggleDraftSopRequired = (noteId: string, required: boolean) => {
    setDraftItemsDirty(true);
    setDraftItems((prev) =>
      prev.map((item) => (item.noteId === noteId ? { ...item, required } : item)),
    );
  };

  const SOP_ONBOARDING_ASSIGN_BATCH_MAX = 50;
  const toggleAssignMember = (userId: string, checked: boolean) => {
    setSelectedMemberIds((prev) => {
      if (!checked) return prev.filter((id) => id !== userId);
      if (prev.includes(userId)) return prev;
      if (prev.length >= SOP_ONBOARDING_ASSIGN_BATCH_MAX) return prev;
      return [...prev, userId];
    });
  };

  const handleSavePack = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draftTitle.trim()) return;
    if (editingPack) {
      updatePack.mutate(editingPack.id);
    } else {
      createPack.mutate();
    }
  };

  const mutationError =
    createPack.error ??
    updatePack.error ??
    deletePack.error ??
    assignMembers.error ??
    unassignMember.error;

  const isSaving = createPack.isPending || updatePack.isPending;

  return (
    <section
      aria-label={t('heading')}
      data-testid="sop-onboarding-packs-panel"
      className="mx-auto w-full max-w-7xl space-y-4 px-4 pb-6 md:px-6"
    >
      <Card padding="md" className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3 className="text-base font-semibold tracking-tight text-foreground">{t('heading')}</h3>
            <p className="text-xs text-muted-foreground">{t('description')}</p>
            {!isManager && (
              <p className="text-xs text-muted-foreground" data-testid="sop-onboarding-manager-hint">
                {t('managerOnlyHint')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {advisorSlot ? (
              <div data-testid="sop-onboarding-advisor-slot" className="shrink-0">
                {advisorSlot}
              </div>
            ) : null}
            {isManager && (
              <>
                <label
                  htmlFor={includeInactiveId}
                  className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8"
                >
                  <Checkbox
                    id={includeInactiveId}
                    checked={includeInactive}
                    onCheckedChange={(checked) => setIncludeInactive(checked === true)}
                    data-testid="sop-packs-include-inactive"
                  />
                  <span>{t('includeInactiveLabel')}</span>
                </label>
                <Button
                  type="button"
                  size="sm"
                  onClick={openCreateDialog}
                  data-testid="sop-packs-create-btn"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('createButton')}</span>
                </Button>
              </>
            )}
          </div>
        </div>

        {mutationError ? <ErrorText>{errorMessage(mutationError)}</ErrorText> : null}

        {packsOverride === undefined && packsQuery.isPending && packs.length === 0 ? (
          <ListSkeleton />
        ) : packsOverride === undefined && packsQuery.error ? (
          <ErrorText>{errorMessage(packsQuery.error)}</ErrorText>
        ) : packs.length === 0 ? (
          <div data-testid="sop-packs-empty">
            <Empty
              compact
              title={t('emptyTitle')}
              hint={t('emptyHint')}
              action={
                isManager ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={openCreateDialog}
                    data-testid="sop-packs-empty-create-btn"
                    className="max-md:min-h-11"
                  >
                    {t('createButton')}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
            <div className="space-y-2" data-testid="sop-packs-list">
              {packs.map((pack) => {
                const selected = pack.id === resolvedPackId;
                return (
                  <div
                    key={pack.id}
                    data-testid={`sop-pack-card-${pack.id}`}
                    className={cn(
                      'rounded-lg border p-3 transition-colors',
                      selected
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-card hover:bg-muted/40',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedPackId(pack.id)}
                      aria-pressed={selected}
                      data-testid={`sop-pack-select-${pack.id}`}
                      className="flex min-h-11 w-full flex-col items-start gap-1 text-left focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                    >
                      <div className="flex w-full flex-wrap items-center justify-between gap-1.5">
                        <span className="text-sm font-medium text-foreground">{pack.title}</span>
                        {!pack.active && <Badge variant="secondary">{t('inactiveBadge')}</Badge>}
                      </div>
                      {pack.roleLabel && (
                        <Badge variant="outline" className="text-xs">
                          {pack.roleLabel}
                        </Badge>
                      )}
                      {pack.description && (
                        <p className="line-clamp-2 text-xs text-muted-foreground">
                          {pack.description}
                        </p>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                        <span>{t('itemCountBadge', { count: pack.itemCount })}</span>
                        <span aria-hidden="true">·</span>
                        <span>{t('assigneeCountBadge', { count: pack.assigneeCount })}</span>
                      </div>
                    </button>
                    {isManager && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => openEditDialog(pack)}
                          data-testid={`sop-pack-edit-${pack.id}`}
                          className="max-md:min-h-11"
                        >
                          {t('editButton')}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setDeleteTarget(pack)}
                          data-testid={`sop-pack-delete-${pack.id}`}
                          className="text-destructive hover:text-destructive max-md:min-h-11"
                        >
                          {t('deleteButton')}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {selectedPack && (
              <div
                className="space-y-4 rounded-lg border border-border bg-muted/20 p-4"
                data-testid="sop-pack-detail"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm font-semibold text-foreground">{selectedPack.title}</h4>
                    {selectedPack.roleLabel && (
                      <Badge variant="outline">{selectedPack.roleLabel}</Badge>
                    )}
                    {!selectedPack.active && (
                      <Badge variant="secondary">{t('inactiveBadge')}</Badge>
                    )}
                  </div>
                  {selectedPack.description && (
                    <p className="text-xs text-muted-foreground">{selectedPack.description}</p>
                  )}
                </div>

                {selectedPack.items.length > 0 && (
                  <ul className="space-y-1.5" data-testid="sop-pack-items-list">
                    {selectedPack.items.map((item) => (
                      <li
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-card px-3 py-2 text-xs"
                      >
                        <a
                          href={`/${encodeURIComponent(slug)}/notes?list=shared&note=${encodeURIComponent(item.noteId)}`}
                          className="font-medium text-foreground hover:text-link hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          {item.title}
                        </a>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={item.required ? 'default' : 'outline'}>
                            {item.required ? t('requiredBadge') : t('optionalBadge')}
                          </Badge>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {isManager && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (selectedMemberIds.length === 0) return;
                      assignMembers.mutate(selectedPack.id);
                    }}
                    className="space-y-3 rounded-lg border border-border bg-card p-3"
                    data-testid="sop-pack-assign-form"
                  >
                    <h5 className="text-xs font-semibold text-foreground">
                      {t('assignSectionTitle')}
                    </h5>
                    {assignableMembers.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t('noMembersHint')}</p>
                    ) : (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('selectMembersLabel')}
                        </p>
                        <div className="grid max-h-40 gap-1.5 overflow-y-auto sm:grid-cols-2">
                          {assignableMembers.map((member) => {
                            const checked = selectedMemberIds.includes(member.userId);
                            const label = member.displayName || member.email;
                            return (
                              <label
                                key={member.userId}
                                className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border/70 px-2.5 py-1.5 text-xs text-foreground hover:bg-muted/40 md:min-h-9"
                              >
                                <Checkbox
                                  checked={checked}
                                  disabled={!checked && selectedMemberIds.length >= SOP_ONBOARDING_ASSIGN_BATCH_MAX}
                                  onCheckedChange={(next) =>
                                    toggleAssignMember(member.userId, next === true)
                                  }
                                  data-testid={`sop-pack-assign-member-${member.userId}`}
                                />
                                <span className="truncate">{label}</span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-end gap-3">
                      <div className="space-y-1">
                        <Label htmlFor={dueOnId} className="text-xs">
                          {t('dueOnLabel')}
                        </Label>
                        <Input
                          id={dueOnId}
                          type="date"
                          value={dueOnDraft}
                          onChange={(e) => setDueOnDraft(e.target.value)}
                          data-testid="sop-pack-assign-due-on"
                          className="w-44 max-md:min-h-11"
                        />
                      </div>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={selectedMemberIds.length === 0 || assignMembers.isPending}
                        loading={assignMembers.isPending}
                        data-testid="sop-pack-assign-submit"
                        className="max-md:min-h-11"
                      >
                        {t('assignButton')}
                      </Button>
                    </div>
                  </form>
                )}

                <div className="space-y-2.5" data-testid="sop-pack-progress-section">
                  <h5 className="text-xs font-semibold text-foreground">{t('progressHeading')}</h5>
                  {progressOverride === undefined && progressQuery.isPending && !progress ? (
                    <ListSkeleton />
                  ) : progressOverride === undefined && progressQuery.error ? (
                    <ErrorText>{errorMessage(progressQuery.error)}</ErrorText>
                  ) : !progress || progress.assignees.length === 0 ? (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="sop-pack-progress-empty"
                    >
                      {t('progressEmpty')}
                    </p>
                  ) : (
                    <div className="space-y-2.5">
                      {progress.assignees.map((assignee) => {
                        const pct = progressPercent(
                          assignee.requiredAcknowledgedCount,
                          assignee.requiredItems,
                        );
                        return (
                          <div
                            key={assignee.assignmentId}
                            data-testid={`sop-pack-assignee-${assignee.assigneeUserId}`}
                            className="space-y-2 rounded-lg border border-border bg-card p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium text-foreground">
                                    {assignee.assigneeName ?? assignee.assigneeUserId}
                                  </span>
                                  {assignee.dueOn && (
                                    <Badge variant="outline" className="text-xs tabular-nums">
                                      {t('dueOnBadge', { date: f.date(assignee.dueOn) })}
                                    </Badge>
                                  )}
                                  {assignee.completed ? (
                                    <Badge variant="secondary" className="text-success">
                                      {t('statusCompleted')}
                                    </Badge>
                                  ) : assignee.outdatedCount > 0 ? (
                                    <Badge variant="outline" className="border-warning/50 text-warning">
                                      {t('statusOutdated', { count: assignee.outdatedCount })}
                                    </Badge>
                                  ) : (
                                    <Badge variant="outline">
                                      {t('statusPending', { count: assignee.pendingCount })}
                                    </Badge>
                                  )}
                                </div>
                                <p className="text-xs text-muted-foreground tabular-nums">
                                  {t('progressFraction', {
                                    done: assignee.requiredAcknowledgedCount,
                                    total: assignee.requiredItems,
                                  })}
                                </p>
                              </div>
                              {isManager && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={unassignMember.isPending}
                                  onClick={() =>
                                    unassignMember.mutate({
                                      packId: selectedPack.id,
                                      assigneeUserId: assignee.assigneeUserId,
                                    })
                                  }
                                  data-testid={`sop-pack-unassign-${assignee.assigneeUserId}`}
                                  className="text-destructive hover:text-destructive max-md:min-h-11"
                                >
                                  {t('unassignButton')}
                                </Button>
                              )}
                            </div>

                            <div
                              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                              aria-hidden="true"
                            >
                              <div
                                className={
                                  assignee.completed ? 'h-full bg-success' : 'h-full bg-primary'
                                }
                                style={{ width: `${pct}%` }}
                              />
                            </div>

                            {assignee.items.length > 0 && (
                              <ul className="flex flex-wrap gap-1.5">
                                {assignee.items.map((item) => (
                                  <li
                                    key={item.noteId}
                                    className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/30 px-2 py-1 text-xs"
                                  >
                                    <span className="max-w-44 truncate text-foreground">
                                      {item.title}
                                    </span>
                                    <span
                                      className={cn(
                                        'font-medium tabular-nums',
                                        item.status === 'acknowledged'
                                          ? 'text-success'
                                          : item.status === 'outdated'
                                            ? 'text-warning'
                                            : 'text-muted-foreground',
                                      )}
                                    >
                                      {item.status === 'acknowledged'
                                        ? t('itemStatusAcknowledged')
                                        : item.status === 'outdated'
                                          ? t('itemStatusOutdated', { rev: item.currentRevision })
                                          : t('itemStatusPending')}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      {isManager && editorOpen && (
        <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
          <DialogContent
            closeLabel={t('cancelButton')}
            className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
            data-testid="sop-pack-editor-dialog"
          >
            <DialogHeader>
              <DialogTitle>{editingPack ? t('editButton') : t('createButton')}</DialogTitle>
              <DialogDescription>{t('description')}</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSavePack} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor={titleId}>{t('titleLabel')}</Label>
                <Input
                  id={titleId}
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                  maxLength={SOP_ONBOARDING_PACK_TITLE_MAX}
                  placeholder={t('titlePlaceholder')}
                  required
                  data-testid="sop-pack-title-input"
                  className="min-h-11 md:min-h-9"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={roleLabelId}>{t('roleLabelField')}</Label>
                <Input
                  id={roleLabelId}
                  value={draftRoleLabel}
                  onChange={(e) => setDraftRoleLabel(e.target.value)}
                  maxLength={SOP_ONBOARDING_PACK_ROLE_MAX}
                  placeholder={t('roleLabelPlaceholder')}
                  data-testid="sop-pack-role-input"
                  className="min-h-11 md:min-h-9"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={descId}>{t('descriptionLabel')}</Label>
                <Textarea
                  id={descId}
                  rows={2}
                  value={draftDescription}
                  onChange={(e) => setDraftDescription(e.target.value)}
                  maxLength={SOP_ONBOARDING_PACK_DESC_MAX}
                  placeholder={t('descriptionPlaceholder')}
                  data-testid="sop-pack-desc-input"
                />
              </div>

              {editingPack && (
                <label
                  htmlFor={activeToggleId}
                  className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground md:min-h-8"
                >
                  <Checkbox
                    id={activeToggleId}
                    checked={draftActive}
                    onCheckedChange={(checked) => setDraftActive(checked === true)}
                    data-testid="sop-pack-active-toggle"
                  />
                  <span>{t('activeLabel')}</span>
                </label>
              )}

              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">{t('selectSopsLabel')}</p>
                {editorSopOptions.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('noActiveSopsHint')}</p>
                ) : (
                  <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2">
                    {editorSopOptions.map((sop) => {
                      const entry = draftItems.find((item) => item.noteId === sop.id);
                      const checked = Boolean(entry);
                      return (
                        <div
                          key={sop.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-1.5"
                        >
                          <label className="inline-flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
                            <Checkbox
                              checked={checked}
                              onCheckedChange={(next) => toggleDraftSop(sop.id, next === true)}
                              data-testid={`sop-pack-pick-${sop.id}`}
                            />
                            <span className="truncate font-medium">{sop.title}</span>
                            {sop.inactive && (
                              <Badge variant="secondary" className="shrink-0">
                                {t('inactiveBadge')}
                              </Badge>
                            )}
                          </label>
                          {checked && (
                            <label className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 text-xs text-muted-foreground md:min-h-8">
                              <Checkbox
                                checked={entry?.required ?? true}
                                onCheckedChange={(next) =>
                                  toggleDraftSopRequired(sop.id, next === true)
                                }
                                data-testid={`sop-pack-required-${sop.id}`}
                              />
                              <span>{t('requiredToggle')}</span>
                            </label>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {(createPack.error || updatePack.error) && (
                <ErrorText>{errorMessage(createPack.error ?? updatePack.error)}</ErrorText>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditorOpen(false)}
                  className="max-md:min-h-11"
                >
                  {t('cancelButton')}
                </Button>
                <Button
                  type="submit"
                  disabled={!draftTitle.trim() || isSaving}
                  loading={isSaving}
                  data-testid="sop-pack-save-btn"
                  className="max-md:min-h-11"
                >
                  {editingPack ? t('saveButton') : t('createSubmitButton')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {isManager && deleteTarget && (
        <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
          <DialogContent
            closeLabel={t('cancelButton')}
            data-testid="sop-pack-delete-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('deleteButton')}</DialogTitle>
              <DialogDescription>
                {t('deleteConfirm', { title: deleteTarget.title })}
              </DialogDescription>
            </DialogHeader>
            {deletePack.error ? <ErrorText>{errorMessage(deletePack.error)}</ErrorText> : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDeleteTarget(null)}
                className="max-md:min-h-11"
              >
                {t('cancelButton')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={deletePack.isPending}
                loading={deletePack.isPending}
                onClick={() => deletePack.mutate(deleteTarget.id)}
                data-testid="sop-pack-delete-confirm"
                className="max-md:min-h-11"
              >
                {t('deleteButton')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
