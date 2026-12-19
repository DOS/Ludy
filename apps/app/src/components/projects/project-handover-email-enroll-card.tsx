// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33A Slice 2 (#10441): Post-Handover Email Sequence Enrollment card inside Project Handover Pack drawer.
// Fetches orpc.projects.handoverPack.emailEnrollOptions lazily when email is enabled and user can write
// on a non-archived project. Defaults to safe Double Opt-In (email.contactInvite) and supports an
// explicit human-attested direct opt-in disclosure (email.changeSubscription / email.createContact)
// with unchecked-by-default @ludy/ui Checkbox, Escape focus return, fresh crypto.randomUUID(), and
// org/cache-epoch + requestSeqRef stale-response fencing.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  EMAIL_CONSENT_ORIGINS,
  type EmailConsentOrigin,
  type ProjectHandoverEmailEnrollOptionsResult,
  type ProjectHandoverEmailIneligibleReason,
  type ProjectHandoverEmailSequenceOption,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import * as apiModule from '../../lib/api.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { handleInlineEscape, useInlineDisclosureFocus } from '../../lib/conversation-focus.ts';
import { useEmailAppEnabled } from '../../lib/cross-app-modules.ts';
import { isModuleOff } from '../../lib/errors.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export type DirectOptInBasis = 'in_person' | 'form' | 'api';
const DIRECT_OPT_IN_BASES: readonly DirectOptInBasis[] = ['in_person', 'form', 'api'];

export interface ProjectHandoverEmailEnrollCardProps {
  projectId: string;
  slug: string;
  canWrite: boolean;
  isArchived: boolean;
  /** Optional caller/test override; when omitted checks deployment + per-org email enablement. */
  emailEnabled?: boolean | undefined;
  /** Optional SSR/test data override so tests can inspect every state deterministically. */
  initialOptions?: ProjectHandoverEmailEnrollOptionsResult | undefined;
}

function getOrgClient(targetSlug: string): typeof apiModule.client {
  let fn: ((s: string) => typeof apiModule.client) | undefined;
  try {
    fn = (apiModule as { clientForOrg?: (s: string) => typeof apiModule.client }).clientForOrg;
  } catch {
    fn = undefined;
  }
  return targetSlug && typeof fn === 'function' ? fn(targetSlug) : apiModule.client;
}

class StaleEmailEnrollOrgContextError extends Error {
  constructor() {
    super('STALE_EMAIL_ENROLL_ORG_CONTEXT');
    this.name = 'StaleEmailEnrollOrgContextError';
  }
}

function isSilentEmailEnrollError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof StaleEmailEnrollOrgContextError) return true;
  if (isModuleOff(error)) return true;
  if (typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return (
    rec.status === 403 ||
    rec.code === 'FORBIDDEN' ||
    rec.data?.code === 'FORBIDDEN' ||
    rec.data?.code === 'MODULE_OFF'
  );
}

const SUB_STATUS_BADGE_VARIANT = {
  subscribed: 'success',
  pending: 'warning',
  unsubscribed: 'secondary',
} as const;

export function resolveHandoverEmailIneligibleReason(
  option: ProjectHandoverEmailSequenceOption | null,
  data: ProjectHandoverEmailEnrollOptionsResult | undefined,
): ProjectHandoverEmailIneligibleReason | null {
  if (option?.ineligibleReason) return option.ineligibleReason;
  if (!data) return null;
  if (!data.contact) return 'no_client_party';
  if (data.contact.erased) return 'erased';
  if (!data.contact.email) return 'no_email';
  if (data.contact.suppressed) return 'suppressed';
  return null;
}

export function ProjectHandoverEmailEnrollCard({
  projectId,
  slug,
  canWrite,
  isArchived,
  emailEnabled,
  initialOptions,
}: ProjectHandoverEmailEnrollCardProps) {
  const t = useTranslations('projects.handoverPack.emailEnroll');
  const tc = useTranslations('common');
  const qc = useQueryClient();

  const sequenceSelectId = useId();
  const basisSelectId = useId();
  const originSelectId = useId();
  const attestCheckboxId = useId();

  const liveOrg = captureCurrentOrg();
  const orgMatches = !slug || liveOrg === null || liveOrg === slug;
  const autoEmailEnabled = useEmailAppEnabled(
    emailEnabled === undefined && canWrite && !isArchived && orgMatches,
  );
  const resolvedEmailEnabled = emailEnabled ?? autoEmailEnabled;
  const active = canWrite && !isArchived && resolvedEmailEnabled && orgMatches;

  const baseOptionsQuery = orpc.projects.handoverPack.emailEnrollOptions.queryOptions({
    input: { projectId },
  });

  const optionsQuery = useQuery({
    ...baseOptionsQuery,
    queryKey: [...baseOptionsQuery.queryKey, slug],
    enabled: active && initialOptions === undefined,
    retry: false,
    queryFn: async (ctx) => {
      const originOrg = captureCurrentOrg();
      if (slug && originOrg !== null && originOrg !== slug) {
        throw new StaleEmailEnrollOrgContextError();
      }
      const originEpoch = getCacheEpoch(qc);
      const runBase = baseOptionsQuery.queryFn as (
        c: typeof ctx,
      ) => Promise<ProjectHandoverEmailEnrollOptionsResult>;
      const result = await runBase(ctx);
      if (!isSameOrgContext(originOrg) || getCacheEpoch(qc) !== originEpoch) {
        throw new StaleEmailEnrollOrgContextError();
      }
      return result;
    },
  });

  const data = initialOptions ?? optionsQuery.data;
  const sequences = useMemo(() => data?.sequences ?? [], [data?.sequences]);

  const defaultSequenceId = useMemo(() => {
    const firstEligible = sequences.find((s) => s.eligible);
    return firstEligible?.sequenceId ?? sequences[0]?.sequenceId ?? '';
  }, [sequences]);

  const [selectedSequenceId, setSelectedSequenceId] = useState(defaultSequenceId);
  const [directModeOpen, setDirectModeOpen] = useState(false);
  const [basis, setBasis] = useState<DirectOptInBasis>('in_person');
  const [origin, setOrigin] = useState<EmailConsentOrigin>('other');
  const [attested, setAttested] = useState(false);
  const [submittingMode, setSubmittingMode] = useState<'doi' | 'direct' | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [statusNotice, setStatusNotice] = useState<{
    tone: 'success' | 'info' | 'warning';
    text: string;
  } | null>(null);

  const directToggleRef = useRef<HTMLButtonElement>(null);
  const directBasisRef = useRef<HTMLSelectElement>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const activeContextRef = useRef({ slug, projectId });
  activeContextRef.current = { slug, projectId };

  const selectedSequence =
    sequences.find((s) => s.sequenceId === selectedSequenceId) ?? sequences[0] ?? null;
  const contact = data?.contact ?? null;
  const ineligibleReason = resolveHandoverEmailIneligibleReason(selectedSequence, data);
  const isSubmitting = submittingMode !== null;
  const directPanelVisible = Boolean(
    active &&
      directModeOpen &&
      selectedSequence?.eligible &&
      selectedSequence.attestedOptInAction !== null &&
      ineligibleReason === null,
  );
  const activeSequenceTopicKey = selectedSequence
    ? `${selectedSequence.sequenceId}:${selectedSequence.topicId}`
    : '';
  const prevSequenceTopicKeyRef = useRef(activeSequenceTopicKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submittingRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    submittingRef.current = false;
    setDirectModeOpen(false);
    setAttested(false);
    setSubmittingMode(null);
    setSubmitError(null);
    setStatusNotice(null);
  }, [slug, projectId]);

  useEffect(() => {
    if (!selectedSequenceId || !sequences.some((s) => s.sequenceId === selectedSequenceId)) {
      setSelectedSequenceId(defaultSequenceId);
    }
  }, [defaultSequenceId, sequences, selectedSequenceId]);

  useEffect(() => {
    if (prevSequenceTopicKeyRef.current !== activeSequenceTopicKey) {
      prevSequenceTopicKeyRef.current = activeSequenceTopicKey;
      setDirectModeOpen(false);
      setAttested(false);
    }
  }, [activeSequenceTopicKey]);

  useEffect(() => {
    if (
      directModeOpen &&
      (!selectedSequence?.eligible ||
        selectedSequence.attestedOptInAction === null ||
        ineligibleReason !== null)
    ) {
      setDirectModeOpen(false);
      setAttested(false);
    }
  }, [directModeOpen, ineligibleReason, selectedSequence]);

  useInlineDisclosureFocus({
    open: directPanelVisible,
    openTargetRef: directBasisRef,
    returnTargetRef: directToggleRef,
    returnReady: !isSubmitting,
  });

  if (!active) return null;

  if (optionsQuery.isError && isSilentEmailEnrollError(optionsQuery.error)) {
    return null;
  }

  if (data && data.emailEnabled === false) {
    return null;
  }

  if (data && data.projectId !== projectId) {
    return null;
  }

  const canSendDoi = Boolean(
    selectedSequence &&
      selectedSequence.eligible &&
      selectedSequence.recommendedAction !== null &&
      ineligibleReason === null &&
      !isSubmitting,
  );
  const canSubmitDirect = Boolean(
    selectedSequence &&
      selectedSequence.eligible &&
      selectedSequence.attestedOptInAction !== null &&
      contact !== null &&
      contact.email !== null &&
      ineligibleReason === null &&
      attested &&
      !isSubmitting,
  );

  const isGuardStillCurrent = (guard: {
    originOrg: string | null;
    originSlug: string;
    originProjectId: string;
    originEpoch: number;
    seq: number;
  }): boolean =>
    mountedRef.current &&
    guard.seq === requestSeqRef.current &&
    isSameOrgContext(guard.originOrg) &&
    getCacheEpoch(qc) === guard.originEpoch &&
    activeContextRef.current.slug === guard.originSlug &&
    activeContextRef.current.projectId === guard.originProjectId;

  const handleSendDoiInvite = async () => {
    if (submittingRef.current || !canSendDoi || !selectedSequence?.recommendedAction) return;
    submittingRef.current = true;
    const guard = {
      originOrg: captureCurrentOrg(),
      originSlug: slug,
      originProjectId: projectId,
      originEpoch: getCacheEpoch(qc),
      seq: (requestSeqRef.current += 1),
    };
    const idempotencyKey = crypto.randomUUID();
    setSubmittingMode('doi');
    setSubmitError(null);
    setStatusNotice(null);

    try {
      const res = await getOrgClient(guard.originSlug).email.contactInvite({
        partyId: selectedSequence.recommendedAction.params.partyId,
        topicId: selectedSequence.recommendedAction.params.topicId,
        idempotencyKey,
      });
      if (!isGuardStillCurrent(guard)) return;

      if (res.status === 'already_subscribed') {
        setStatusNotice({ tone: 'info', text: t('statusAlreadySubscribed') });
      } else if (res.status === 'suppressed') {
        setStatusNotice({ tone: 'warning', text: t('statusSuppressed') });
      } else {
        setStatusNotice({
          tone: 'success',
          text: t('statusDoiSent', { sequence: selectedSequence.sequenceName }),
        });
        toast(t('doiSentToast'), 'success');
      }
      await qc.invalidateQueries({ queryKey: baseOptionsQuery.queryKey });
    } catch (err) {
      if (!isGuardStillCurrent(guard)) return;
      setSubmitError(err);
    } finally {
      if (guard.seq === requestSeqRef.current) {
        submittingRef.current = false;
      }
      if (isGuardStillCurrent(guard)) {
        setSubmittingMode(null);
      }
    }
  };

  const handleDirectSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingRef.current || !canSubmitDirect || !selectedSequence?.attestedOptInAction || !contact?.email) {
      return;
    }
    submittingRef.current = true;
    const guard = {
      originOrg: captureCurrentOrg(),
      originSlug: slug,
      originProjectId: projectId,
      originEpoch: getCacheEpoch(qc),
      seq: (requestSeqRef.current += 1),
    };
    const idempotencyKey = crypto.randomUUID();
    setSubmittingMode('direct');
    setSubmitError(null);
    setStatusNotice(null);

    try {
      const api = getOrgClient(guard.originSlug);
      const action = selectedSequence.attestedOptInAction;
      if (action.command === 'email.subscription.change') {
        await api.email.changeSubscription({
          contactPointId: action.params.contactPointId,
          topicId: action.params.topicId,
          action: 'opt_in',
          basis,
          source: origin,
          idempotencyKey,
        });
      } else {
        const trimmedName = contact.partyName?.trim().slice(0, 200);
        await api.email.createContact({
          partyId: action.params.partyId,
          ...(trimmedName ? { name: trimmedName } : {}),
          email: action.params.email,
          topicIds: [...action.params.topicIds],
          consentBasis: basis,
          consentSource: origin,
          idempotencyKey,
        });
      }
      if (!isGuardStillCurrent(guard)) return;

      setDirectModeOpen(false);
      setAttested(false);
      setStatusNotice({
        tone: 'success',
        text: t('statusDirectEnrolled', { sequence: selectedSequence.sequenceName }),
      });
      toast(t('directEnrolledToast'), 'success');
      await qc.invalidateQueries({ queryKey: baseOptionsQuery.queryKey });
    } catch (err) {
      if (!isGuardStillCurrent(guard)) return;
      setSubmitError(err);
    } finally {
      if (guard.seq === requestSeqRef.current) {
        submittingRef.current = false;
      }
      if (isGuardStillCurrent(guard)) {
        setSubmittingMode(null);
      }
    }
  };

  return (
    <Card data-testid="handover-email-enroll-card">
      <CardContent className="space-y-3 p-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {selectedSequence?.subscriptionStatus && (
              <Badge
                variant={SUB_STATUS_BADGE_VARIANT[selectedSequence.subscriptionStatus]}
                data-testid="handover-email-sub-status-badge"
              >
                {t(`subStatus.${selectedSequence.subscriptionStatus}`)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
        </div>

        {initialOptions === undefined && optionsQuery.isPending ? (
          <p className="text-xs text-muted-foreground" data-testid="handover-email-loading">
            {t('loading')}
          </p>
        ) : initialOptions === undefined && optionsQuery.isError ? (
          <ErrorText>{errorMessage(optionsQuery.error)}</ErrorText>
        ) : (
          <>
            <div
              className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/20 px-3 py-2 text-xs"
              data-testid="handover-email-recipient"
            >
              <span className="text-muted-foreground">{t('recipientLabel')}</span>
              {!contact ? (
                <Badge variant="outline">{t('recipientMissing')}</Badge>
              ) : contact.erased ? (
                <Badge variant="destructive">{t('recipientErased')}</Badge>
              ) : !contact.email ? (
                <>
                  {contact.partyName && (
                    <span className="font-medium text-foreground">{contact.partyName}</span>
                  )}
                  <Badge variant="outline">{t('recipientNoEmail')}</Badge>
                </>
              ) : (
                <>
                  {contact.partyName && (
                    <span className="font-medium text-foreground">{contact.partyName}</span>
                  )}
                  <span className="break-all text-muted-foreground">{contact.email}</span>
                  {contact.suppressed && (
                    <Badge variant="destructive">{t('recipientSuppressed')}</Badge>
                  )}
                </>
              )}
            </div>

            {sequences.length === 0 ? (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                data-testid="handover-email-empty-sequences"
              >
                <span>{t('emptySequences')}</span>
                <Link
                  to="/$slug/email"
                  params={{ slug }}
                  className={`text-link underline ${PHONE_TARGET}`}
                  data-testid="handover-email-open-app-link"
                >
                  {t('openEmailLink')}
                </Link>
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor={sequenceSelectId}>{t('sequenceLabel')}</Label>
                  <NativeSelect
                    id={sequenceSelectId}
                    value={selectedSequence?.sequenceId ?? ''}
                    onChange={(e) => {
                      setSelectedSequenceId(e.target.value);
                      setDirectModeOpen(false);
                      setAttested(false);
                      setSubmitError(null);
                      setStatusNotice(null);
                    }}
                    disabled={isSubmitting}
                    className="w-full [&>select]:min-h-11"
                    data-testid="handover-email-sequence-select"
                  >
                    {sequences.map((seq) => (
                      <NativeSelectOption key={seq.sequenceId} value={seq.sequenceId}>
                        {t('sequenceOption', {
                          name: seq.sequenceName,
                          topic: seq.topicName,
                          steps: seq.stepCount,
                        })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {selectedSequence && (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('topicMeta', {
                        topic: selectedSequence.topicName,
                        steps: selectedSequence.stepCount,
                      })}
                    </p>
                  )}
                </div>

                {ineligibleReason && (
                  <p
                    className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground"
                    role="status"
                    data-testid="handover-email-ineligible-reason"
                    data-reason={ineligibleReason}
                  >
                    {t(`ineligible.${ineligibleReason}`)}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={submittingMode === 'doi'}
                    disabled={!canSendDoi}
                    onClick={() => void handleSendDoiInvite()}
                    data-testid="handover-email-doi-submit"
                  >
                    {submittingMode === 'doi' ? t('doiSubmittingBtn') : t('doiSubmitBtn')}
                  </Button>

                  <Button
                    ref={directToggleRef}
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={
                      isSubmitting ||
                      !selectedSequence?.eligible ||
                      selectedSequence.attestedOptInAction === null ||
                      ineligibleReason !== null
                    }
                    aria-expanded={directPanelVisible}
                    onClick={() => {
                      setDirectModeOpen((prev) => {
                        const next = !prev;
                        if (!next) setAttested(false);
                        return next;
                      });
                      setSubmitError(null);
                    }}
                    data-testid="handover-email-direct-toggle"
                  >
                    {t('directToggleBtn')}
                  </Button>
                </div>

                {directPanelVisible && (
                  <form
                    className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
                    data-testid="handover-email-direct-panel"
                    onKeyDown={(e) =>
                      handleInlineEscape(
                        e,
                        () => {
                          setDirectModeOpen(false);
                          setAttested(false);
                        },
                        isSubmitting,
                      )
                    }
                    onSubmit={(e) => void handleDirectSubmit(e)}
                  >
                    <p className="text-xs text-muted-foreground">{t('directPanelHint')}</p>

                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={basisSelectId} className="text-xs">
                          {t('basisLabel')}
                        </Label>
                        <NativeSelect
                          ref={directBasisRef}
                          id={basisSelectId}
                          value={basis}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'in_person' || val === 'form' || val === 'api') {
                              setBasis(val);
                            }
                          }}
                          disabled={isSubmitting}
                          className="w-full [&>select]:min-h-11"
                          data-testid="handover-email-basis-select"
                        >
                          {DIRECT_OPT_IN_BASES.map((item) => (
                            <NativeSelectOption key={item} value={item}>
                              {t(`basis.${item}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={originSelectId} className="text-xs">
                          {t('originLabel')}
                        </Label>
                        <NativeSelect
                          id={originSelectId}
                          value={origin}
                          onChange={(e) => {
                            const nextOrigin = EMAIL_CONSENT_ORIGINS.find(
                              (item) => item === e.target.value,
                            );
                            if (nextOrigin) setOrigin(nextOrigin);
                          }}
                          disabled={isSubmitting}
                          className="w-full [&>select]:min-h-11"
                          data-testid="handover-email-origin-select"
                        >
                          {EMAIL_CONSENT_ORIGINS.map((item) => (
                            <NativeSelectOption key={item} value={item}>
                              {t(`origins.${item}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    </div>

                    <label
                      htmlFor={attestCheckboxId}
                      className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground"
                    >
                      <Checkbox
                        id={attestCheckboxId}
                        checked={attested}
                        disabled={isSubmitting}
                        onCheckedChange={(checked) => setAttested(checked === true)}
                        data-testid="handover-email-attest-checkbox"
                      />
                      <span>{t('attestLabel')}</span>
                    </label>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="submit"
                        className="min-h-11"
                        loading={submittingMode === 'direct'}
                        disabled={!canSubmitDirect}
                        data-testid="handover-email-direct-submit"
                      >
                        {submittingMode === 'direct'
                          ? t('directSubmittingBtn')
                          : t('directSubmitBtn')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-11"
                        disabled={isSubmitting}
                        onClick={() => {
                          setDirectModeOpen(false);
                          setAttested(false);
                        }}
                        data-testid="handover-email-direct-cancel"
                      >
                        {tc('cancel')}
                      </Button>
                    </div>
                  </form>
                )}
              </>
            )}

            {submitError !== null && <ErrorText>{errorMessage(submitError)}</ErrorText>}

            {statusNotice && (
              <p
                role="status"
                className={
                  statusNotice.tone === 'success'
                    ? 'text-xs font-medium text-success'
                    : statusNotice.tone === 'warning'
                      ? 'text-xs font-medium text-warning'
                      : 'text-xs text-muted-foreground'
                }
                data-testid="handover-email-status-notice"
              >
                {statusNotice.text}
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
