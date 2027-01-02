// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 17B (#7795, S17-2): Authenticated HR Pre-boarding Invites Panel in /hr/recruiting.
// - Create 1-time capability links (shown once with copy button, SHA-256 hashed in DB).
// - List invites with masked presence pills only (never unseals PII on list).
// - Reveal sensitive SubjectVault fields only after 5-min MFA step-up (<StepUpPrompt />).
// - 1-click Approve (creates or updates payroll_employee with sealed PII) / Reject / Revoke.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrPreboardingInviteCreated,
  HrPreboardingInviteDetail,
  HrPreboardingInviteStatus,
  HrPreboardingInviteSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import {
  handleOptimisticQueueError,
  isSameOrgContext,
  prepareOptimisticQueueMutation,
  useMountedRef,
} from './hr/hr-optimistic-queue.ts';
import { HrKeyValuePanelSkeleton, QueueCardsSkeleton } from './hr/hr-skeletons.tsx';
import { NativeShareButton } from './native-share-button.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { HrPreboardingAiPanel } from './hr-preboarding-ai-panel.tsx';
import { Empty, ErrorText } from './ui.tsx';

export interface HrPreboardingCandidateOption {
  id: string;
  displayName: string;
  email: string | null;
  phone: string | null;
}

export function HrPreboardingPanel({
  candidates,
}: {
  candidates: readonly HrPreboardingCandidateOption[];
}) {
  const t = useTranslations('hrPreboarding');
  const tRecruit = useTranslations('hrRecruiting');
  const fieldPrefix = useId();
  const mountedRef = useMountedRef();

  const [showForm, setShowForm] = useState(false);
  const [candidateId, setCandidateId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [expectedStartDate, setExpectedStartDate] = useState('');
  const [welcomeNote, setWelcomeNote] = useState('');
  const [createdInvite, setCreatedInvite] = useState<HrPreboardingInviteCreated | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<HrPreboardingInviteStatus | ''>('');
  const [revealedInviteId, setRevealedInviteId] = useState<string | null>(null);
  const [stepUpInviteId, setStepUpInviteId] = useState<string | null>(null);

  const listQueryOptions = orpc.hr.preboarding.list.queryOptions({
    input: statusFilter ? { status: statusFilter } : {},
  });
  const listQuery = useQuery(listQueryOptions);

  const detailQuery = useQuery({
    ...orpc.hr.preboarding.get.queryOptions({
      input: { inviteId: revealedInviteId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: revealedInviteId !== null,
    retry: false,
  });

  const refreshList = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.preboarding.list.key() });
  };

  const createMutation = useMutation({
    mutationFn: () =>
      client.hr.preboarding.create({
        ...(candidateId ? { candidateId } : {}),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        ...(expectedStartDate.trim() ? { expectedStartDate: expectedStartDate.trim() } : {}),
        ...(welcomeNote.trim() ? { welcomeNote: welcomeNote.trim() } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (mountedRef.current) {
        setCreatedInvite(res);
        setShowForm(false);
        setCandidateId('');
        setDisplayName('');
        setEmail('');
        setPhone('');
        setExpectedStartDate('');
        setWelcomeNote('');
      }
      toast(t('toast.created'), 'success');
      await refreshList();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (inviteId: string) => client.hr.preboarding.revoke({ inviteId }),
    onMutate: (inviteId) =>
      prepareOptimisticQueueMutation<HrPreboardingInviteSummary>({
        itemId: inviteId,
        cancelPrefixKey: orpc.hr.preboarding.list.key(),
        queryKey: listQueryOptions.queryKey,
        statusFilter,
        nextStatus: 'revoked',
        previousNote: undefined,
        updateRow: (row) => ({ ...row, status: 'revoked' }),
      }),
    onError: (err, _inviteId, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => tRecruit('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      toast(t('toast.revoked'), 'success');
    },
    onSettled: async (_res, _err, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshList();
    },
  });

  const approveMutation = useMutation({
    mutationFn: (inviteId: string) => client.hr.preboarding.approve({ inviteId }),
    onMutate: (inviteId) =>
      prepareOptimisticQueueMutation<HrPreboardingInviteSummary>({
        itemId: inviteId,
        cancelPrefixKey: orpc.hr.preboarding.list.key(),
        queryKey: listQueryOptions.queryKey,
        statusFilter,
        nextStatus: 'approved',
        previousNote: undefined,
        updateRow: (row) => ({ ...row, status: 'approved' }),
      }),
    onError: (err, _inviteId, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => tRecruit('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      if (mountedRef.current) setRevealedInviteId(null);
      toast(t('toast.approved'), 'success');
    },
    onSettled: async (_res, _err, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      await Promise.all([
        refreshList(),
        queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.list.key() }),
      ]);
    },
  });

  const rejectMutation = useMutation({
    mutationFn: (inviteId: string) => client.hr.preboarding.reject({ inviteId }),
    onMutate: (inviteId) =>
      prepareOptimisticQueueMutation<HrPreboardingInviteSummary>({
        itemId: inviteId,
        cancelPrefixKey: orpc.hr.preboarding.list.key(),
        queryKey: listQueryOptions.queryKey,
        statusFilter,
        nextStatus: 'rejected',
        previousNote: undefined,
        updateRow: (row) => ({ ...row, status: 'rejected' }),
      }),
    onError: (err, _inviteId, context) =>
      handleOptimisticQueueError({
        err,
        context,
        mountedRef,
        formatRollbackToast: (message) => tRecruit('toast.rollbackFailed', { message }),
      }),
    onSuccess: (_res, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      if (mountedRef.current) setRevealedInviteId(null);
      toast(t('toast.rejected'), 'success');
    },
    onSettled: async (_res, _err, _inviteId, context) => {
      if (!isSameOrgContext(context)) return;
      await refreshList();
    },
  });

  const handleCandidateSelect = (id: string) => {
    setCandidateId(id);
    const chosen = candidates.find((c) => c.id === id);
    if (chosen) {
      if (!displayName.trim()) setDisplayName(chosen.displayName);
      if (!email.trim() && chosen.email) setEmail(chosen.email);
      if (!phone.trim() && chosen.phone) setPhone(chosen.phone);
    }
  };

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    createMutation.mutate();
  };

  const handleRevealClick = (inviteId: string) => {
    if (revealedInviteId === inviteId && !isStepUpRequired(detailQuery.error)) {
      setRevealedInviteId(null);
      setStepUpInviteId(null);
      return;
    }
    setStepUpInviteId(null);
    setRevealedInviteId(inviteId);
  };

  const inviteUrl = createdInvite
    ? `${typeof window !== 'undefined' ? (window.location?.origin ?? '') : ''}${createdInvite.path}`
    : null;

  const copyLink = async (url: string, id: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(url);
        toast(t('copied'), 'success');
      } catch {
        // Clipboard unavailable in restricted contexts.
      }
    }
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2500);
  };

  const items: readonly HrPreboardingInviteSummary[] = listQuery.data ?? [];
  const activeDetail: HrPreboardingInviteDetail | null = detailQuery.data ?? null;

  return (
    <section className="rounded-lg border bg-card p-4" data-testid="hr-preboarding-panel">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t('statusFilterLabel')}
            className={PHONE_TARGET}
            value={statusFilter}
            onChange={(e) => {
              const nextStatus = e.target.value as HrPreboardingInviteStatus | '';
              startTransition(() => setStatusFilter(nextStatus));
            }}
            data-testid="hr-preboarding-status-filter"
          >
            <NativeSelectOption value="">{t('statusAll')}</NativeSelectOption>
            <NativeSelectOption value="pending">{t('statuses.pending')}</NativeSelectOption>
            <NativeSelectOption value="submitted">{t('statuses.submitted')}</NativeSelectOption>
            <NativeSelectOption value="approved">{t('statuses.approved')}</NativeSelectOption>
            <NativeSelectOption value="rejected">{t('statuses.rejected')}</NativeSelectOption>
            <NativeSelectOption value="revoked">{t('statuses.revoked')}</NativeSelectOption>
          </NativeSelect>
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            aria-expanded={showForm}
            onClick={() => setShowForm((v) => !v)}
            data-testid="hr-preboarding-new-button"
          >
            {showForm ? t('cancelCreate') : t('createButton')}
          </Button>
        </div>
      </div>

      {createdInvite && inviteUrl && (
        <Alert className="mb-4" data-testid="hr-preboarding-created-link">
          <AlertTitle>{t('createdTitle')}</AlertTitle>
          <AlertDescription className="mt-2 space-y-2">
            <p className="text-xs text-muted-foreground">{t('createdHint')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Input readOnly value={inviteUrl} className="min-w-full flex-1 font-mono text-xs sm:min-w-48" />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => void copyLink(inviteUrl, createdInvite.inviteId)}
              >
                {copiedId === createdInvite.inviteId ? t('copied') : t('copyLink')}
              </Button>
              <NativeShareButton
                url={inviteUrl}
                title={t('shareTitle')}
                label={t('shareLink')}
                ariaLabel={t('shareAria')}
                sharedToast={t('shared')}
                copiedToast={t('copied')}
                failedToast={t('shareFailed')}
                testId="hr-preboarding-share-link"
                size="sm"
                createStaleCheck={() => {
                  const startedOrg = getCurrentOrg();
                  return () => getCurrentOrg() !== startedOrg;
                }}
              />
            </div>
          </AlertDescription>
        </Alert>
      )}

      {showForm && (
        <form
          onSubmit={handleCreateSubmit}
          className="mb-4 space-y-3 rounded-md bg-muted/30 p-3"
          data-testid="hr-preboarding-create-form"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldPrefix}-candidate`}>{t('candidateSelectLabel')}</Label>
              <NativeSelect
                id={`${fieldPrefix}-candidate`}
                className={PHONE_TARGET}
                value={candidateId}
                onChange={(e) => handleCandidateSelect(e.target.value)}
              >
                <NativeSelectOption value="">{t('candidateNone')}</NativeSelectOption>
                {candidates.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldPrefix}-start`}>{t('expectedStartLabel')}</Label>
              <Input
                id={`${fieldPrefix}-start`}
                type="date"
                className={PHONE_TARGET}
                value={expectedStartDate}
                onChange={(e) => setExpectedStartDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldPrefix}-name`}>{t('displayNameLabel')}</Label>
              <Input
                id={`${fieldPrefix}-name`}
                className={PHONE_TARGET}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldPrefix}-email`}>{t('emailLabel')}</Label>
              <Input
                id={`${fieldPrefix}-email`}
                type="email"
                className={PHONE_TARGET}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${fieldPrefix}-note`}>{t('welcomeNoteLabel')}</Label>
              <Input
                id={`${fieldPrefix}-note`}
                className={PHONE_TARGET}
                value={welcomeNote}
                onChange={(e) => setWelcomeNote(e.target.value)}
              />
            </div>
          </div>
          {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}
          <Button type="submit" size="sm" className={PHONE_TARGET} loading={createMutation.isPending}>
            {t('submitCreate')}
          </Button>
        </form>
      )}

      {listQuery.isPending ? (
        <QueueCardsSkeleton rows={3} showActions testId="hr-preboarding-skeleton" />
      ) : listQuery.error ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : items.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
      ) : (
        <div className="divide-y divide-border rounded-md bg-muted/30">
          {items.map((item) => {
            const isRevealing = revealedInviteId === item.id;
            const needsStepUp =
              stepUpInviteId === item.id || (isRevealing && isStepUpRequired(detailQuery.error));
            const rowBusy =
              revokeMutation.isPending || approveMutation.isPending || rejectMutation.isPending;
            return (
              <div key={item.id} className="space-y-2.5 p-3" data-testid={`hr-preboarding-item-${item.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">
                        {item.displayName ?? t('unnamedCandidate')}
                      </span>
                      <Badge variant={item.status === 'submitted' ? 'default' : 'outline'}>
                        {t(`statuses.${item.status}`)}
                      </Badge>
                      {item.pdplConsentAt && (
                        <Badge variant="outline">{t('pdplConsentedBadge')}</Badge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {[item.jobTitle, item.email, item.phone].filter(Boolean).join(' | ')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    {item.hasNationalId && <Badge variant="outline">{t('fieldTags.nationalId')}</Badge>}
                    {item.hasTaxCode && <Badge variant="outline">{t('fieldTags.taxCode')}</Badge>}
                    {item.hasInsuranceNumber && <Badge variant="outline">{t('fieldTags.insuranceNumber')}</Badge>}
                    {item.hasBankAccount && <Badge variant="outline">{t('fieldTags.bankAccount')}</Badge>}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {item.status === 'pending' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={revokeMutation.isPending && revokeMutation.variables === item.id}
                      disabled={rowBusy}
                      onClick={() => revokeMutation.mutate(item.id)}
                    >
                      {t('revokeButton')}
                    </Button>
                  )}
                  {item.status === 'submitted' && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-expanded={isRevealing && activeDetail?.id === item.id}
                        loading={isRevealing && detailQuery.isFetching}
                        onClick={() => handleRevealClick(item.id)}
                        data-testid={`hr-preboarding-reveal-${item.id}`}
                      >
                        {isRevealing && activeDetail ? t('hideDetailsButton') : t('revealDetailsButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={approveMutation.isPending && approveMutation.variables === item.id}
                        disabled={rowBusy}
                        onClick={() => approveMutation.mutate(item.id)}
                        data-testid={`hr-preboarding-approve-${item.id}`}
                      >
                        {t('approveButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={rejectMutation.isPending && rejectMutation.variables === item.id}
                        disabled={rowBusy}
                        onClick={() => rejectMutation.mutate(item.id)}
                      >
                        {t('rejectButton')}
                      </Button>
                    </>
                  )}
                </div>

                {needsStepUp && (
                  <StepUpPrompt
                    action={t('stepUpAction')}
                    onVerified={() => {
                      setStepUpInviteId(null);
                      setRevealedInviteId(item.id);
                      void detailQuery.refetch();
                    }}
                    onCancel={() => {
                      setStepUpInviteId(null);
                      setRevealedInviteId(null);
                    }}
                  />
                )}

                {isRevealing && detailQuery.isPending && !needsStepUp && (
                  <HrKeyValuePanelSkeleton
                    fields={5}
                    rows={0}
                    testId="hr-preboarding-detail-skeleton"
                  />
                )}
                {isRevealing && detailQuery.error && !isStepUpRequired(detailQuery.error) && (
                  <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
                )}
                {revokeMutation.error && revokeMutation.variables === item.id && (
                  <ErrorText>{errorMessage(revokeMutation.error)}</ErrorText>
                )}
                {approveMutation.error && approveMutation.variables === item.id && (
                  <ErrorText>{errorMessage(approveMutation.error)}</ErrorText>
                )}
                {rejectMutation.error && rejectMutation.variables === item.id && (
                  <ErrorText>{errorMessage(rejectMutation.error)}</ErrorText>
                )}

                {isRevealing && activeDetail && activeDetail.id === item.id && (
                  <div className="grid grid-cols-1 gap-2 rounded-md bg-background/70 p-3 text-xs sm:grid-cols-2">
                    <p>
                      <span className="text-muted-foreground">{t('detailLabels.nationalId')}:</span>{' '}
                      <span className="font-mono font-medium">{activeDetail.nationalId ?? '-'}</span>
                    </p>
                    <p>
                      <span className="text-muted-foreground">{t('detailLabels.taxCode')}:</span>{' '}
                      <span className="font-mono font-medium">{activeDetail.taxCode ?? '-'}</span>
                    </p>
                    <p>
                      <span className="text-muted-foreground">{t('detailLabels.insuranceNumber')}:</span>{' '}
                      <span className="font-mono font-medium">{activeDetail.insuranceNumber ?? '-'}</span>
                    </p>
                    <p>
                      <span className="text-muted-foreground">{t('detailLabels.bankAccount')}:</span>{' '}
                      <span className="font-mono font-medium">
                        {activeDetail.bankCode ? `${activeDetail.bankCode} - ` : ''}
                        {activeDetail.bankAccount ?? '-'}
                      </span>
                    </p>
                    <p className="sm:col-span-2">
                      <span className="text-muted-foreground">{t('detailLabels.address')}:</span>{' '}
                      {activeDetail.address ?? '-'}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <HrPreboardingAiPanel />
    </section>
  );
}
