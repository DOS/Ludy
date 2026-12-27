// SPDX-License-Identifier: AGPL-3.0-only
// Sticky/inline multi-select bulk action bar and human confirmation modal for Contacts & Companies lists (#11198).
// Viewers can select contacts/companies and export formula-safe CSV; editors (owner/admin/member) can confirm bulk
// Add Tags, Remove Tags, Assign Owner, Update Lifecycle Stage (Contacts), and Safe Archive/Restore via crm.contact.bulk_update.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PARTY_BULK_MAX,
  PARTY_BULK_TAGS_MAX,
  PARTY_LIFECYCLE_STAGES,
  PARTY_TAG_MAX_LENGTH,
  normalizePartyTag,
  type Contact,
  type PartyBulkUpdate,
  type PartyBulkUpdateResult,
  type PartyLifecycleStage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildContactsCsv,
  contactsCsvFilename,
  downloadContactsCsv,
  type ContactCsvExportLabels,
  type ContactCsvMember,
} from '../lib/contact-csv-export.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText, Field } from './ui.tsx';

type BulkActionKind = PartyBulkUpdate['action'];

const UNASSIGNED_SENTINEL = '__unassigned__';

function splitTagInput(raw: string): string[] {
  return raw
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function parseTagList(raws: readonly string[]): { tags: string[]; invalid: boolean } {
  const seen = new Map<string, string>();
  let invalid = false;
  for (const raw of raws) {
    const normalized = normalizePartyTag(raw);
    if (normalized === null) {
      invalid = true;
      continue;
    }
    const key = normalized.toLowerCase();
    if (!seen.has(key)) seen.set(key, normalized);
  }
  const tags = [...seen.values()].sort((a, b) => {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    if (la < lb) return -1;
    if (la > lb) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return { tags, invalid };
}

export function buildContactCsvLabels(
  t: (key: string, values?: Record<string, string | number>) => string,
): ContactCsvExportLabels {
  return {
    headers: {
      name: t('bulk.csvHeaders.name'),
      company: t('bulk.csvHeaders.company'),
      email: t('bulk.csvHeaders.email'),
      phone: t('bulk.csvHeaders.phone'),
      taxCode: t('bulk.csvHeaders.taxCode'),
      website: t('bulk.csvHeaders.website'),
      address: t('bulk.csvHeaders.address'),
      jobTitle: t('bulk.csvHeaders.jobTitle'),
      peopleCount: t('bulk.csvHeaders.peopleCount'),
      lifecycleStage: t('bulk.csvHeaders.lifecycleStage'),
      targetTier: t('bulk.csvHeaders.targetTier'),
      owner: t('bulk.csvHeaders.owner'),
      tags: t('bulk.csvHeaders.tags'),
      openDeals: t('bulk.csvHeaders.openDeals'),
      baseCurrency: t('bulk.csvHeaders.baseCurrency'),
      archived: t('bulk.csvHeaders.archived'),
      createdAt: t('bulk.csvHeaders.createdAt'),
    },
    lifecycleLabels: {
      target: t('lifecycle.stage.target'),
      lead: t('lifecycle.stage.lead'),
      prospect: t('lifecycle.stage.prospect'),
      customer: t('lifecycle.stage.customer'),
      churned: t('lifecycle.stage.churned'),
    },
    tierLabels: {
      a: t('lifecycle.tier.a'),
      b: t('lifecycle.tier.b'),
      c: t('lifecycle.tier.c'),
    },
    yesLabel: t('filters.yes'),
    noLabel: t('filters.no'),
  };
}

export interface ContactBulkBarProps {
  mode: 'people' | 'companies';
  selectedContacts: readonly Contact[];
  cappedAtMax: boolean;
  canEdit: boolean;
  showingArchived: boolean;
  disabled?: boolean | undefined;
  members: readonly ContactCsvMember[];
  orgSlug?: string | undefined;
  baseCurrency?: string | undefined;
  hasCustomFields?: boolean | undefined;
  onClearSelection: () => void;
  onBulkSuccess?: ((result: PartyBulkUpdateResult, action: BulkActionKind) => void) | undefined;
}

export function ContactBulkBar({
  mode,
  selectedContacts,
  cappedAtMax,
  canEdit,
  showingArchived,
  disabled = false,
  members,
  orgSlug,
  baseCurrency,
  hasCustomFields = false,
  onClearSelection,
  onBulkSuccess,
}: ContactBulkBarProps) {
  const t = useTranslations('contacts');
  const common = useTranslations('common');

  const [modalAction, setModalAction] = useState<BulkActionKind | null>(null);
  const [tagInput, setTagInput] = useState('');
  const [selectedRemoveTags, setSelectedRemoveTags] = useState<string[]>([]);
  const [targetOwnerChoice, setTargetOwnerChoice] = useState('');
  const [targetLifecycleStage, setTargetLifecycleStage] = useState<'' | PartyLifecycleStage>('');
  const [notice, setNotice] = useState<string | null>(null);

  const scopeKey = `${orgSlug ?? ''}:${mode}`;
  const currentScopeRef = useRef(scopeKey);
  const startedScopeRef = useRef(scopeKey);
  const activeActionRef = useRef<BulkActionKind | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const shouldFocusNoticeRef = useRef(false);

  const bulkMutation = useMutation(
    orpc.crm.contacts.bulkUpdate.mutationOptions({
      onSuccess: (result) => {
        if (startedScopeRef.current !== currentScopeRef.current) return;
        const completedAction = activeActionRef.current;
        setModalAction(null);
        setTagInput('');
        setSelectedRemoveTags([]);
        onClearSelection();
        void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.get.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.getProfile.key() });
        const updated = result.updatedIds.length;
        const skipped = result.skippedIds.length;
        shouldFocusNoticeRef.current = true;
        if (updated === 0 && skipped > 0) {
          setNotice(t('bulk.resultAllSkipped', { skipped }));
        } else if (skipped > 0) {
          setNotice(t('bulk.resultWithSkipped', { updated, skipped }));
        } else {
          setNotice(t('bulk.resultUpdated', { updated }));
        }
        if (completedAction) {
          onBulkSuccess?.(result, completedAction);
        }
      },
    }),
  );

  const { reset: resetBulkMutation } = bulkMutation;
  useEffect(() => {
    if (currentScopeRef.current !== scopeKey) {
      currentScopeRef.current = scopeKey;
      shouldFocusNoticeRef.current = false;
      resetBulkMutation();
      setModalAction(null);
      setNotice(null);
    }
  }, [scopeKey, resetBulkMutation]);

  useEffect(() => {
    if (shouldFocusNoticeRef.current && notice !== null && modalAction === null) {
      shouldFocusNoticeRef.current = false;
      noticeRef.current?.focus();
    }
  }, [notice, modalAction]);

  const existingSelectedTags = useMemo(() => {
    const seen = new Map<string, string>();
    for (const contact of selectedContacts) {
      for (const tag of contact.profile?.tags ?? []) {
        const lower = tag.toLowerCase();
        if (!seen.has(lower)) seen.set(lower, tag);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [selectedContacts]);

  const openModal = (action: BulkActionKind) => {
    bulkMutation.reset();
    setNotice(null);
    setTagInput('');
    setSelectedRemoveTags([]);
    setTargetOwnerChoice('');
    setTargetLifecycleStage('');
    setModalAction(action);
  };

  const closeModal = () => {
    if (bulkMutation.isPending) return;
    bulkMutation.reset();
    setModalAction(null);
  };

  const count = selectedContacts.length;
  const parsedAdd = useMemo(() => parseTagList(splitTagInput(tagInput)), [tagInput]);
  const parsedRemove = useMemo(
    () => parseTagList([...selectedRemoveTags, ...splitTagInput(tagInput)]),
    [selectedRemoveTags, tagInput],
  );
  const parsedAddTags = parsedAdd.tags;
  const parsedRemoveTags = parsedRemove.tags;
  const tagOverflow =
    (modalAction === 'add_tags' && (parsedAdd.invalid || parsedAddTags.length > PARTY_BULK_TAGS_MAX)) ||
    (modalAction === 'remove_tags' && (parsedRemove.invalid || parsedRemoveTags.length > PARTY_BULK_TAGS_MAX));

  const selectedMember =
    targetOwnerChoice && targetOwnerChoice !== UNASSIGNED_SENTINEL
      ? (members.find((m) => m.userId === targetOwnerChoice) ?? null)
      : null;

  const targetOwnerLabel =
    targetOwnerChoice === UNASSIGNED_SENTINEL
      ? t('bulk.unassignedOwner')
      : selectedMember
        ? (selectedMember.displayName || selectedMember.email)
        : '';

  const canConfirm =
    !disabled &&
    count > 0 &&
    !tagOverflow &&
    ((modalAction === 'add_tags' && parsedAddTags.length > 0) ||
      (modalAction === 'remove_tags' && parsedRemoveTags.length > 0) ||
      (modalAction === 'assign_owner' && (targetOwnerChoice === UNASSIGNED_SENTINEL || selectedMember !== null)) ||
      (modalAction === 'set_lifecycle_stage' && targetLifecycleStage !== '') ||
      modalAction === 'archive' ||
      modalAction === 'unarchive');

  const handleConfirm = (e: FormEvent) => {
    e.preventDefault();
    if (!modalAction || !canConfirm || bulkMutation.isPending) return;
    const partyIds = selectedContacts.slice(0, PARTY_BULK_MAX).map((c) => c.id);
    startedScopeRef.current = currentScopeRef.current;
    activeActionRef.current = modalAction;

    if (modalAction === 'add_tags') {
      bulkMutation.mutate({ action: 'add_tags', partyIds, tags: parsedAddTags });
      return;
    }

    if (modalAction === 'remove_tags') {
      bulkMutation.mutate({ action: 'remove_tags', partyIds, tags: parsedRemoveTags });
      return;
    }

    if (modalAction === 'assign_owner') {
      bulkMutation.mutate({
        action: 'assign_owner',
        partyIds,
        ownerUserId: targetOwnerChoice === UNASSIGNED_SENTINEL ? null : targetOwnerChoice,
      });
      return;
    }

    if (modalAction === 'set_lifecycle_stage' && targetLifecycleStage !== '') {
      bulkMutation.mutate({
        action: 'set_lifecycle_stage',
        partyIds,
        lifecycleStage: targetLifecycleStage,
      });
      return;
    }

    if (modalAction === 'archive') {
      bulkMutation.mutate({ action: 'archive', partyIds });
      return;
    }

    if (modalAction === 'unarchive') {
      bulkMutation.mutate({ action: 'unarchive', partyIds });
    }
  };

  const finishExportCsv = (
    customFieldsExport?: {
      definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'];
      byEntityId: Record<string, Record<string, string | boolean | null>>;
    },
  ) => {
    const csv = buildContactsCsv(
      selectedContacts,
      mode,
      members,
      buildContactCsvLabels((key, values) => t(key as never, values as never)),
      baseCurrency,
      customFieldsExport,
    );
    downloadContactsCsv(contactsCsvFilename(mode, orgSlug), csv);
    shouldFocusNoticeRef.current = true;
    setNotice(t('bulk.exportedCsv', { count }));
  };

  const handleExportSelectedCsv = () => {
    if (count === 0) return;
    if (!hasCustomFields) {
      finishExportCsv();
      return;
    }
    const entityType = mode === 'companies' ? 'company' : 'contact';
    void (async () => {
      let customFieldsExport:
        | {
            definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'];
            byEntityId: Record<string, Record<string, string | boolean | null>>;
          }
        | undefined;
      try {
        const entityIds = selectedContacts.map((c) => c.id);
        const CHUNK = 500;
        let definitions: Awaited<ReturnType<typeof client.crm.crmCustomFields.valuesBatch>>['definitions'] = [];
        const byEntityId: Record<string, Record<string, string | boolean | null>> = {};
        for (let i = 0; i < entityIds.length; i += CHUNK) {
          const batch = await client.crm.crmCustomFields.valuesBatch({
            entityType,
            entityIds: entityIds.slice(i, i + CHUNK),
          });
          if (i === 0 && Array.isArray(batch?.definitions)) definitions = batch.definitions;
          if (definitions.length === 0) break;
          if (batch?.byEntityId && typeof batch.byEntityId === 'object') {
            Object.assign(byEntityId, batch.byEntityId);
          }
        }
        if (definitions.length > 0) {
          customFieldsExport = { definitions, byEntityId };
        }
      } catch (err) {
        shouldFocusNoticeRef.current = true;
        setNotice(errorMessage(err));
        return;
      }
      finishExportCsv(customFieldsExport);
    })();
  };

  const toggleRemoveQuickTag = (tag: string) => {
    setSelectedRemoveTags((prev) =>
      prev.some((existing) => existing.toLowerCase() === tag.toLowerCase())
        ? prev.filter((existing) => existing.toLowerCase() !== tag.toLowerCase())
        : [...prev, tag],
    );
  };

  if (count === 0 && notice === null) return null;

  return (
    <>
      {notice !== null && (
        <div
          ref={noticeRef}
          tabIndex={-1}
          role="status"
          aria-live="polite"
          data-testid="contact-bulk-notice"
          className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground outline-none"
        >
          <span>{notice}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            aria-label={t('bulk.dismissNotice')}
            onClick={() => setNotice(null)}
          >
            {common('close')}
          </Button>
        </div>
      )}

      {count > 0 && (
        <div
          role="region"
          aria-label={t(mode === 'companies' ? 'bulk.companiesBarAria' : 'bulk.barAria')}
          data-testid="contact-bulk-bar"
          className="sticky top-2 z-20 mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/95 px-3 py-2 shadow-sm backdrop-blur"
        >
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="secondary" data-testid="contact-bulk-selected-count">
              {t(mode === 'companies' ? 'bulk.selectedCompaniesCount' : 'bulk.selectedCount', { count })}
            </Badge>
            {cappedAtMax && (
              <span className="text-xs text-muted-foreground" data-testid="contact-bulk-cap-indicator">
                {t('bulk.cappedAtMax', { max: PARTY_BULK_MAX })}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {canEdit && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="contact-bulk-add-tags-btn"
                  disabled={disabled || bulkMutation.isPending}
                  onClick={() => openModal('add_tags')}
                >
                  {t('bulk.addTags')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="contact-bulk-remove-tags-btn"
                  disabled={disabled || bulkMutation.isPending}
                  onClick={() => openModal('remove_tags')}
                >
                  {t('bulk.removeTags')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  data-testid="contact-bulk-assign-owner-btn"
                  disabled={disabled || bulkMutation.isPending}
                  onClick={() => openModal('assign_owner')}
                >
                  {t('bulk.assignOwner')}
                </Button>
                {mode === 'people' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    data-testid="contact-bulk-lifecycle-btn"
                    disabled={disabled || bulkMutation.isPending}
                    onClick={() => openModal('set_lifecycle_stage')}
                  >
                    {t('bulk.setLifecycleStage')}
                  </Button>
                )}
                {showingArchived ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    data-testid="contact-bulk-unarchive-btn"
                    disabled={disabled || bulkMutation.isPending}
                    onClick={() => openModal('unarchive')}
                  >
                    {t('bulk.unarchive')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    data-testid="contact-bulk-archive-btn"
                    disabled={disabled || bulkMutation.isPending}
                    onClick={() => openModal('archive')}
                  >
                    {t('bulk.archive')}
                  </Button>
                )}
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              data-testid="contact-bulk-export-csv-btn"
              disabled={disabled || bulkMutation.isPending}
              onClick={handleExportSelectedCsv}
            >
              {t('bulk.exportCsv')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              data-testid="contact-bulk-clear-btn"
              disabled={bulkMutation.isPending}
              onClick={() => {
                setNotice(null);
                onClearSelection();
              }}
            >
              {t('bulk.clearSelection')}
            </Button>
          </div>
        </div>
      )}

      <Dialog
        open={modalAction !== null}
        onOpenChange={(open) => {
          if (!open) closeModal();
        }}
      >
        {modalAction !== null && (
          <DialogContent closeLabel={common('close')} data-testid="contact-bulk-confirm-dialog">
            <DialogHeader>
              <DialogTitle>{t(`bulk.modalTitle.${modalAction}`)}</DialogTitle>
              <DialogDescription>{t(`bulk.modalDescription.${modalAction}`)}</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleConfirm} className="space-y-4">
              {modalAction === 'add_tags' && (
                <div className="space-y-2">
                  <Field label={t('bulk.tagsLabel')} hint={t('bulk.tagsHint')}>
                    {(control) => (
                      <Input
                        {...control}
                        value={tagInput}
                        disabled={bulkMutation.isPending}
                        placeholder={t('bulk.tagsPlaceholder')}
                        data-testid="contact-bulk-tags-input"
                        onChange={(e) => setTagInput(e.target.value)}
                      />
                    )}
                  </Field>
                  {parsedAddTags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5" data-testid="contact-bulk-tags-preview">
                      {parsedAddTags.map((tag) => (
                        <Badge key={tag} variant="secondary">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {modalAction === 'remove_tags' && (
                <div className="space-y-3">
                  {existingSelectedTags.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-muted-foreground">{t('bulk.existingTagsLabel')}</p>
                      <div className="flex flex-wrap gap-1.5" data-testid="contact-bulk-existing-tags">
                        {existingSelectedTags.map((tag) => {
                          const picked = selectedRemoveTags.some((item) => item.toLowerCase() === tag.toLowerCase());
                          return (
                            <Button
                              key={tag}
                              type="button"
                              size="sm"
                              variant={picked ? 'default' : 'outline'}
                              aria-pressed={picked}
                              className={PHONE_TARGET}
                              disabled={bulkMutation.isPending}
                              onClick={() => toggleRemoveQuickTag(tag)}
                            >
                              {tag}
                            </Button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <Field label={t('bulk.removeTagsLabel')} hint={t('bulk.tagsHint')}>
                    {(control) => (
                      <Input
                        {...control}
                        value={tagInput}
                        disabled={bulkMutation.isPending}
                        placeholder={t('bulk.tagsPlaceholder')}
                        data-testid="contact-bulk-remove-tags-input"
                        onChange={(e) => setTagInput(e.target.value)}
                      />
                    )}
                  </Field>
                </div>
              )}

              {modalAction === 'assign_owner' && (
                <Field label={t('bulk.ownerLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={targetOwnerChoice}
                      disabled={bulkMutation.isPending}
                      data-testid="contact-bulk-owner-select"
                      onChange={(e) => setTargetOwnerChoice(e.target.value)}
                    >
                      <NativeSelectOption value="">{t('bulk.ownerPlaceholder')}</NativeSelectOption>
                      <NativeSelectOption value={UNASSIGNED_SENTINEL}>{t('bulk.unassignedOwner')}</NativeSelectOption>
                      {members.map((member) => (
                        <NativeSelectOption key={member.userId} value={member.userId}>
                          {member.displayName || member.email}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              )}

              {modalAction === 'set_lifecycle_stage' && (
                <Field label={t('lifecycle.stageLabel')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      value={targetLifecycleStage}
                      disabled={bulkMutation.isPending}
                      data-testid="contact-bulk-lifecycle-select"
                      onChange={(e) => setTargetLifecycleStage(e.target.value as '' | PartyLifecycleStage)}
                    >
                      <NativeSelectOption value="">{t('bulk.lifecyclePlaceholder')}</NativeSelectOption>
                      {PARTY_LIFECYCLE_STAGES.map((stage) => (
                        <NativeSelectOption key={stage} value={stage}>
                          {t(`lifecycle.stage.${stage}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              )}

              {tagOverflow && (
                <ErrorText>
                  {t('bulk.tagsLimitError', { maxCount: String(PARTY_BULK_TAGS_MAX), maxLength: String(PARTY_TAG_MAX_LENGTH) })}
                </ErrorText>
              )}

              {canConfirm && (
                <div
                  data-testid="contact-bulk-confirm-summary"
                  className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
                >
                  {modalAction === 'add_tags'
                    ? t('bulk.confirmSummary.add_tags', { count, tags: parsedAddTags.join(', ') })
                    : modalAction === 'remove_tags'
                      ? t('bulk.confirmSummary.remove_tags', { count, tags: parsedRemoveTags.join(', ') })
                      : modalAction === 'assign_owner'
                        ? t('bulk.confirmSummary.assign_owner', { count, target: targetOwnerLabel })
                        : modalAction === 'set_lifecycle_stage' && targetLifecycleStage !== ''
                          ? t('bulk.confirmSummary.set_lifecycle_stage', {
                              count,
                              target: t(`lifecycle.stage.${targetLifecycleStage}`),
                            })
                          : modalAction === 'archive'
                            ? t('bulk.confirmSummary.archive', { count })
                            : t('bulk.confirmSummary.unarchive', { count })}
                </div>
              )}

              {bulkMutation.error !== null && <ErrorText>{errorMessage(bulkMutation.error)}</ErrorText>}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  disabled={bulkMutation.isPending}
                  onClick={closeModal}
                >
                  {common('cancel')}
                </Button>
                <Button
                  type="submit"
                  variant={modalAction === 'archive' ? 'destructive' : 'default'}
                  className={PHONE_TARGET}
                  data-testid="contact-bulk-confirm-btn"
                  loading={bulkMutation.isPending}
                  disabled={!canConfirm || bulkMutation.isPending}
                >
                  {bulkMutation.isPending
                    ? t('bulk.updating')
                    : modalAction === 'archive'
                      ? t('bulk.confirmArchiveButton', { count })
                      : t('bulk.confirmButton', { count })}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
