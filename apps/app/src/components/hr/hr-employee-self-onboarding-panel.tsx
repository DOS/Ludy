// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 (S41-3, #11946): Employee Peek Sheet Self-Onboarding Link panel.
// - Generates single-use /-/preboard#<token> links scoped to employeeId (never persisted to storage).
// - Displays masked presence badges by default (hides VN-only BHXH badge on Global orgs).
// - Triggers 5-min MFA step-up via hr.preboarding.invite.get for sensitive field inspection,
//   supports 1-click Approve / Reject / Revoke, and clears all plaintext tokens & revealed data
//   immediately on employee switch, org switch, or drawer close/unmount.
import type {
  HrPreboardingInviteCreated,
  HrPreboardingInviteDetail,
  HrPreboardingInviteStatus,
  HrPreboardingInviteSummary,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText, LoadError } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

const STATUS_BADGE_VARIANT: Record<HrPreboardingInviteStatus, 'outline' | 'warning' | 'secondary' | 'destructive'> = {
  pending: 'outline',
  submitted: 'warning',
  approved: 'secondary',
  rejected: 'destructive',
  revoked: 'secondary',
};

function formatDateTime(iso: string | null | undefined, locale: Locale): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

export interface HrEmployeeSelfOnboardingPanelProps {
  employeeId: string;
  active: boolean;
  isGlobalOrg?: boolean | undefined;
  orgSlug?: string | undefined;
  createdInvite?: HrPreboardingInviteCreated | null | undefined;
  onCreatedInviteChange?: ((next: HrPreboardingInviteCreated | null) => void) | undefined;
  ownerAliveRef?: { current: boolean } | undefined;
}

export function HrEmployeeSelfOnboardingPanel({
  employeeId,
  active,
  isGlobalOrg = false,
  orgSlug = '',
  createdInvite: controlledCreatedInvite,
  onCreatedInviteChange,
  ownerAliveRef,
}: HrEmployeeSelfOnboardingPanelProps) {
  const t = useTranslations('hrEmployees.selfOnboardingPanel');
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';

  const [uncontrolledCreatedInvite, setUncontrolledCreatedInvite] = useState<HrPreboardingInviteCreated | null>(null);
  const createdInvite = controlledCreatedInvite !== undefined ? controlledCreatedInvite : uncontrolledCreatedInvite;
  const setCreatedInvite = (next: HrPreboardingInviteCreated | null) => {
    if (onCreatedInviteChange) onCreatedInviteChange(next);
    else setUncontrolledCreatedInvite(next);
  };
  const [copied, setCopied] = useState(false);
  const [revealedInviteId, setRevealedInviteId] = useState<string | null>(null);
  const [stepUpInviteId, setStepUpInviteId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const employeeIdRef = useRef(employeeId);
  const orgSlugRef = useRef(orgSlug);
  employeeIdRef.current = employeeId;
  orgSlugRef.current = orgSlug;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const captureMutationScope = () => ({
    employeeId: employeeIdRef.current,
    orgSlug: orgSlugRef.current,
    currentOrg: getCurrentOrg(),
  });

  const isSameScope = (scope: { employeeId: string; orgSlug: string; currentOrg: string | null } | undefined) =>
    mountedRef.current &&
    scope !== undefined &&
    employeeIdRef.current === scope.employeeId &&
    orgSlugRef.current === scope.orgSlug &&
    getCurrentOrg() === scope.currentOrg;

  const isCreateTargetAlive = (scope: { employeeId: string; orgSlug: string; currentOrg: string | null } | undefined) => {
    if (scope === undefined || getCurrentOrg() !== scope.currentOrg) return false;
    if (onCreatedInviteChange && ownerAliveRef) {
      return ownerAliveRef.current && employeeIdRef.current === scope.employeeId && orgSlugRef.current === scope.orgSlug;
    }
    return isSameScope(scope);
  };

  const listQuery = useQuery({
    ...orpc.hr.preboarding.list.queryOptions({ input: { employeeId } }),
    ...ONCE,
    gcTime: 0,
  });

  const detailQuery = useQuery({
    ...orpc.hr.preboarding.get.queryOptions({ input: { inviteId: revealedInviteId ?? '' } }),
    ...ONCE,
    enabled: revealedInviteId !== null,
    retry: false,
    gcTime: 0,
  });

  useEffect(() => {
    if (revealedInviteId !== null && detailQuery.error && isStepUpRequired(detailQuery.error)) {
      setStepUpInviteId(revealedInviteId);
    }
  }, [revealedInviteId, detailQuery.error]);

  const invalidateAfterChange = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.preboarding.list.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.today.actionFeed.key() }),
    ]);
  };

  const createMutation = useMutation({
    onMutate: () => captureMutationScope(),
    mutationFn: () =>
      client.hr.preboarding.create({
        employeeId,
        inviteKind: 'employee_self_onboarding',
      }),
    onSuccess: async (created, _vars, scope) => {
      const invalidation = invalidateAfterChange();
      if (isCreateTargetAlive(scope)) {
        setCreatedInvite(created);
        if (mountedRef.current) setCopied(false);
        toast(t('toast.created'), 'success', { holdUntil: invalidation });
      }
      await invalidation;
    },
    onError: (err, _vars, scope) => {
      if (!isSameScope(scope)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const revokeMutation = useMutation({
    onMutate: () => captureMutationScope(),
    mutationFn: (inviteId: string) => client.hr.preboarding.revoke({ inviteId }),
    onSuccess: async (_res, inviteId, scope) => {
      const invalidation = invalidateAfterChange();
      if (isCreateTargetAlive(scope) && createdInvite?.inviteId === inviteId) {
        setCreatedInvite(null);
        if (mountedRef.current) setCopied(false);
      }
      if (isSameScope(scope)) {
        toast(t('toast.revoked'), 'success', { holdUntil: invalidation });
      }
      await invalidation;
    },
    onError: (err, _vars, scope) => {
      if (!isSameScope(scope)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const approveMutation = useMutation({
    onMutate: () => captureMutationScope(),
    mutationFn: (inviteId: string) => client.hr.preboarding.approve({ inviteId }),
    onSuccess: async (_res, inviteId, scope) => {
      queryClient.removeQueries({ queryKey: orpc.hr.preboarding.get.key() });
      const invalidation = invalidateAfterChange();
      if (isSameScope(scope)) {
        if (revealedInviteId === inviteId) {
          setRevealedInviteId(null);
          setStepUpInviteId(null);
        }
        toast(t('toast.approved'), 'success', { holdUntil: invalidation });
      }
      await invalidation;
    },
    onError: (err, _vars, scope) => {
      if (!isSameScope(scope)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const rejectMutation = useMutation({
    onMutate: () => captureMutationScope(),
    mutationFn: (inviteId: string) => client.hr.preboarding.reject({ inviteId }),
    onSuccess: async (_res, inviteId, scope) => {
      queryClient.removeQueries({ queryKey: orpc.hr.preboarding.get.key() });
      const invalidation = invalidateAfterChange();
      if (isSameScope(scope)) {
        if (revealedInviteId === inviteId) {
          setRevealedInviteId(null);
          setStepUpInviteId(null);
        }
        toast(t('toast.rejected'), 'success', { holdUntil: invalidation });
      }
      await invalidation;
    },
    onError: (err, _vars, scope) => {
      if (!isSameScope(scope)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const resetMutationsRef = useRef(() => {
    createMutation.reset();
    revokeMutation.reset();
    approveMutation.reset();
    rejectMutation.reset();
  });
  resetMutationsRef.current = () => {
    createMutation.reset();
    revokeMutation.reset();
    approveMutation.reset();
    rejectMutation.reset();
  };

  // Immediately clear local tokens, revealed PII, and mutation errors whenever the employee, org, or panel unmounts.
  // When createdInvite is controlled by Detail, Detail owns clearing it on employee/org change or drawer close so
  // switching quick tabs inside the same employee drawer does not discard an uncopied link.
  useEffect(() => {
    setUncontrolledCreatedInvite(null);
    setCopied(false);
    setRevealedInviteId(null);
    setStepUpInviteId(null);
    resetMutationsRef.current();
    return () => {
      setUncontrolledCreatedInvite(null);
      setRevealedInviteId(null);
      setStepUpInviteId(null);
      queryClient.removeQueries({ queryKey: orpc.hr.preboarding.get.key() });
    };
  }, [employeeId, orgSlug]);

  const invites: readonly HrPreboardingInviteSummary[] = listQuery.data ?? [];
  const createdFullUrl =
    createdInvite && typeof window !== 'undefined'
      ? `${window.location?.origin ?? ''}${createdInvite.path}`
      : createdInvite?.path ?? '';

  const handleCopy = async () => {
    if (!createdFullUrl) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopied(false);
      return;
    }
    try {
      await navigator.clipboard.writeText(createdFullUrl);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const handleHideDetail = () => {
    setRevealedInviteId(null);
    setStepUpInviteId(null);
    queryClient.removeQueries({ queryKey: orpc.hr.preboarding.get.key() });
  };

  const revealedDetail: HrPreboardingInviteDetail | null =
    revealedInviteId !== null && detailQuery.data?.id === revealedInviteId ? detailQuery.data : null;

  return (
    <Card className="block space-y-3 p-4" data-testid="hr-employee-self-onboarding-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {active && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={createMutation.isPending}
            onClick={() => createMutation.mutate()}
            data-testid="hr-peek-self-onboarding-generate"
          >
            {createMutation.isPending ? t('generating') : t('generateButton')}
          </Button>
        )}
      </div>

      {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}

      {createdInvite && (
        <Alert data-testid="hr-peek-self-onboarding-created">
          <AlertTitle>{t('createdTitle')}</AlertTitle>
          <AlertDescription className="mt-1 space-y-2">
            <p className="text-xs text-muted-foreground">{t('createdHint')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <code
                className="min-w-0 flex-1 break-all rounded border border-border bg-muted/40 px-2 py-1.5 text-xs text-foreground"
                data-testid="hr-peek-self-onboarding-link-url"
              >
                {createdFullUrl}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => void handleCopy()}
                data-testid="hr-peek-self-onboarding-copy"
              >
                {copied ? t('copied') : t('copyLink')}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-peek-self-onboarding-expiry">
              {t('expiresAt', { at: formatDateTime(createdInvite.expiresAt, locale) })}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {listQuery.isError && (
        <LoadError error={listQuery.error} refetch={listQuery.refetch} isFetching={listQuery.isFetching} />
      )}

      {!listQuery.isError && !listQuery.isPending && invites.length === 0 && (
        <p className="text-xs text-muted-foreground" data-testid="hr-peek-self-onboarding-empty">
          {t('empty')}
        </p>
      )}

      {invites.length > 0 && (
        <div className="space-y-2" data-testid="hr-peek-self-onboarding-list">
          {invites.map((invite) => {
            const isRevealed = revealedInviteId === invite.id;
            const showingStepUp = stepUpInviteId === invite.id;
            const expiresMs = Date.parse(invite.expiresAt);
            const isExpired = invite.status === 'pending' && Number.isFinite(expiresMs) && expiresMs <= Date.now();
            const detail = isRevealed ? revealedDetail : null;
            const hasVisibleBadges =
              invite.hasNationalId ||
              invite.hasTaxCode ||
              (!isGlobalOrg && invite.hasInsuranceNumber) ||
              invite.hasBankAccount ||
              Boolean(invite.hasEmergencyContact);

            return (
              <div
                key={invite.id}
                className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
                data-testid="hr-peek-self-onboarding-row"
                data-invite-id={invite.id}
                data-status={isExpired ? 'expired' : invite.status}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge
                      variant={isExpired ? 'secondary' : STATUS_BADGE_VARIANT[invite.status]}
                      data-testid="hr-peek-self-onboarding-status"
                    >
                      {isExpired ? t('statuses.expired') : t(`statuses.${invite.status}`)}
                    </Badge>
                    {invite.pdplConsentAt !== null && (
                      <Badge variant="outline" data-testid="hr-peek-self-onboarding-consented">
                        {t('privacyConsented')}
                      </Badge>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {invite.submittedAt
                      ? t('submittedAt', { at: formatDateTime(invite.submittedAt, locale) })
                      : t('expiresAt', { at: formatDateTime(invite.expiresAt, locale) })}
                  </span>
                </div>

                {invite.status === 'submitted' && invite.displayName && (
                  <p className="text-xs text-foreground" data-testid="hr-peek-self-onboarding-submitted-name">
                    <span className="text-muted-foreground">{t('detailLabels.displayName')}: </span>
                    <span className="font-medium">{invite.displayName}</span>
                  </p>
                )}

                {hasVisibleBadges && (
                  <div className="flex flex-wrap gap-1.5" data-testid="hr-peek-self-onboarding-badges">
                    {invite.hasNationalId && (
                      <Badge variant="outline" data-testid="hr-peek-badge-national-id">
                        {t('fieldBadges.nationalId')}
                      </Badge>
                    )}
                    {invite.hasTaxCode && (
                      <Badge variant="outline" data-testid="hr-peek-badge-tax-code">
                        {t('fieldBadges.taxCode')}
                      </Badge>
                    )}
                    {!isGlobalOrg && invite.hasInsuranceNumber && (
                      <Badge variant="outline" data-testid="hr-peek-badge-insurance">
                        {t('fieldBadges.insuranceNumber')}
                      </Badge>
                    )}
                    {invite.hasBankAccount && (
                      <Badge variant="outline" data-testid="hr-peek-badge-bank">
                        {t('fieldBadges.bankAccount')}
                      </Badge>
                    )}
                    {invite.hasEmergencyContact && (
                      <Badge variant="outline" data-testid="hr-peek-badge-emergency">
                        {t('fieldBadges.emergencyContact')}
                      </Badge>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {invite.status === 'pending' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={revokeMutation.isPending && revokeMutation.variables === invite.id}
                      onClick={() => revokeMutation.mutate(invite.id)}
                      data-testid="hr-peek-self-onboarding-revoke"
                    >
                      {t('revokeButton')}
                    </Button>
                  )}

                  {invite.status === 'submitted' && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-expanded={isRevealed}
                        onClick={() => {
                          if (isRevealed) {
                            handleHideDetail();
                          } else {
                            setStepUpInviteId(null);
                            setRevealedInviteId(invite.id);
                          }
                        }}
                        data-testid="hr-peek-self-onboarding-reveal"
                      >
                        {isRevealed ? t('hideButton') : t('revealButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={approveMutation.isPending && approveMutation.variables === invite.id}
                        disabled={rejectMutation.isPending}
                        onClick={() => approveMutation.mutate(invite.id)}
                        data-testid="hr-peek-self-onboarding-approve"
                      >
                        {t('approveButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={rejectMutation.isPending && rejectMutation.variables === invite.id}
                        disabled={approveMutation.isPending}
                        onClick={() => rejectMutation.mutate(invite.id)}
                        data-testid="hr-peek-self-onboarding-reject"
                      >
                        {t('rejectButton')}
                      </Button>
                    </>
                  )}
                </div>

                {showingStepUp && (
                  <div className="pt-1" data-testid="hr-peek-self-onboarding-stepup">
                    <StepUpPrompt
                      action={t('stepUpAction')}
                      onVerified={() => {
                        setStepUpInviteId(null);
                        void detailQuery.refetch();
                      }}
                      onCancel={handleHideDetail}
                    />
                  </div>
                )}

                {isRevealed && detailQuery.error && !isStepUpRequired(detailQuery.error) && (
                  <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
                )}

                {detail && (
                  <dl
                    className="grid gap-2 rounded-md border border-border bg-background p-3 text-xs sm:grid-cols-2"
                    data-testid="hr-peek-self-onboarding-detail"
                  >
                    {detail.displayName && (
                      <div className="sm:col-span-2">
                        <dt className="text-muted-foreground">{t('detailLabels.displayName')}</dt>
                        <dd className="font-medium text-foreground" data-testid="hr-peek-detail-display-name">
                          {detail.displayName}
                        </dd>
                      </div>
                    )}
                    {detail.email && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.email')}</dt>
                        <dd className="text-foreground">{detail.email}</dd>
                      </div>
                    )}
                    {detail.phone && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.phone')}</dt>
                        <dd className="font-mono text-foreground">{detail.phone}</dd>
                      </div>
                    )}
                    {detail.birthDate && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.birthDate')}</dt>
                        <dd className="tabular-nums text-foreground">{detail.birthDate}</dd>
                      </div>
                    )}
                    {detail.address && (
                      <div className="sm:col-span-2">
                        <dt className="text-muted-foreground">{t('detailLabels.address')}</dt>
                        <dd className="text-foreground">{detail.address}</dd>
                      </div>
                    )}
                    {detail.emergencyContact && (
                      <div className="sm:col-span-2">
                        <dt className="text-muted-foreground">{t('detailLabels.emergencyContact')}</dt>
                        <dd className="text-foreground" data-testid="hr-peek-detail-emergency">
                          {detail.emergencyContact}
                        </dd>
                      </div>
                    )}
                    {detail.nationalId && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.nationalId')}</dt>
                        <dd className="font-mono text-foreground" data-testid="hr-peek-detail-national-id">
                          {detail.nationalId}
                        </dd>
                      </div>
                    )}
                    {detail.taxCode && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.taxCode')}</dt>
                        <dd className="font-mono text-foreground" data-testid="hr-peek-detail-tax-code">
                          {detail.taxCode}
                        </dd>
                      </div>
                    )}
                    {!isGlobalOrg && detail.insuranceNumber && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.insuranceNumber')}</dt>
                        <dd className="font-mono text-foreground" data-testid="hr-peek-detail-insurance">
                          {detail.insuranceNumber}
                        </dd>
                      </div>
                    )}
                    {(detail.bankName || detail.bankCode) && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.bankName')}</dt>
                        <dd className="text-foreground" data-testid="hr-peek-detail-bank-name">
                          {[detail.bankName, detail.bankCode].filter(Boolean).join(' - ')}
                        </dd>
                      </div>
                    )}
                    {detail.bankRoutingCode && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.bankRoutingCode')}</dt>
                        <dd className="font-mono text-foreground" data-testid="hr-peek-detail-bank-routing">
                          {detail.bankRoutingCode}
                        </dd>
                      </div>
                    )}
                    {detail.bankAccount && (
                      <div>
                        <dt className="text-muted-foreground">{t('detailLabels.bankAccount')}</dt>
                        <dd className="font-mono text-foreground" data-testid="hr-peek-detail-bank-account">
                          {detail.bankAccount}
                        </dd>
                      </div>
                    )}
                    {!isGlobalOrg && detail.dependents.length > 0 && (
                      <div className="sm:col-span-2">
                        <dt className="text-muted-foreground">{t('detailLabels.dependents')}</dt>
                        <dd className="text-foreground">
                          {detail.dependents
                            .map((d) => (d.birthDate ? `${d.fullName} (${d.birthDate})` : d.fullName))
                            .join(', ')}
                        </dd>
                      </div>
                    )}
                  </dl>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(revokeMutation.error || approveMutation.error || rejectMutation.error) && (
        <ErrorText>
          {errorMessage(revokeMutation.error ?? approveMutation.error ?? rejectMutation.error)}
        </ErrorText>
      )}
    </Card>
  );
}
