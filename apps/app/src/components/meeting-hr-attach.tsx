// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): Meeting detail panel for attaching published interview or 1:1
// minutes to an HR candidate or employee record with separate PDPL consent, and for detaching
// existing links. Shows only id-only markers (M6) to owners, admins, and the meeting recorder.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ERASED_NAME,
  HR_MINUTES_COPY_CONSENT_METHODS,
  HR_MINUTES_COPY_KINDS,
  type HrMinutesCopyConsentMethod,
  type HrMinutesCopyKind,
  type MeetingLanguage,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { HR_MINUTES_COPY_NOTICE, noticeLanguageFor, otherNoticeLanguage, type RecordingNoticeLanguage } from '@ludy/meeting-recorder';
import { Alert } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { copyPlainText, filterHrAttachTargets } from '../lib/meeting-governance-handoffs-workbench.ts';
import { installedModules } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, LoadError } from './ui.tsx';

const PDPL_SUBJECT_NAME_MAX_LENGTH = 200;

/**
 * Normalizes a PDPL data-subject name for validation and submission:
 * strips invisible format/bidi/tag chars (`\p{Cf}`), lone UTF-16 surrogates (`\p{Cs}`),
 * and non-whitespace control chars (`\p{Cc}`), composes Vietnamese diacritics to NFC,
 * and collapses whitespace runs to single ASCII spaces.
 */
export function sanitizePdplSubjectName(raw: string): string {
  return raw
    .replace(/[\p{Cf}\p{Cs}]+/gu, '')
    .replace(/\p{White_Space}+/gu, ' ')
    .replace(/\p{Cc}+/gu, '')
    .normalize('NFC')
    .replace(/ {2,}/g, ' ')
    .trim();
}

interface AttachMutationVars {
  kind: HrMinutesCopyKind;
  targetId: string;
  consentMethod: HrMinutesCopyConsentMethod;
  consentSubjectName: string;
  repeat: boolean;
  reqMeetingId: string;
  reqOrgId: string;
  reqOrgEpoch: number;
  reqCacheEpoch: number;
  reqContextKey: string;
  reqEpoch: number;
  reqAttempt: number;
}

interface DetachMutationVars {
  copyId: string;
  reqMeetingId: string;
  reqOrgId: string;
  reqOrgEpoch: number;
  reqCacheEpoch: number;
  reqContextKey: string;
  reqEpoch: number;
  reqAttempt: number;
}

function hasHrModule(): boolean {
  try {
    return installedModules().includes('hr');
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string' && direct) return direct;
  const nested = (error as { data?: { code?: unknown } }).data?.code;
  return typeof nested === 'string' && nested ? nested : null;
}

export function MeetingHrAttachPanel({
  meetingId,
  visibility,
  language = 'vi',
  isRecorder,
  hasPublished = true,
}: {
  meetingId: string;
  visibility?: MeetingVisibility;
  language?: MeetingLanguage;
  isRecorder: boolean;
  hasPublished?: boolean;
}) {
  const t = useTranslations('meetings.hrAttach');
  const f = useFormat();
  const baseId = useId();
  const headingId = `${baseId}-heading`;
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgId = orgQuery.data?.orgId ?? '';
  const role = orgQuery.data?.role ?? '';
  const isManager = role === 'owner' || role === 'admin';
  const hrInstalled = hasHrModule();

  const canSeePanel = isRecorder || isManager;
  const linksQuery = useQuery({
    ...orpc.meetings.minutesHr.list.queryOptions({ input: { meetingId } }),
    enabled: canSeePanel,
    refetchOnWindowFocus: false,
  });

  const linksData = linksQuery.data;
  const isAttendeesOnly = visibility === 'attendees';
  const canAttach =
    Boolean(linksData) &&
    isRecorder &&
    isManager &&
    hasPublished &&
    isAttendeesOnly &&
    hrInstalled &&
    Boolean(linksData?.enabled) &&
    Boolean(linksData?.legalSignOffReady);

  const [formOpen, setFormOpen] = useState(false);
  const [kind, setKind] = useState<HrMinutesCopyKind>('interview');
  const [targetId, setTargetId] = useState('');
  const [subjectName, setSubjectName] = useState('');
  const [targetSearch, setTargetSearch] = useState('');
  const [consentMethod, setConsentMethod] = useState<HrMinutesCopyConsentMethod>('told_at_start');
  const [noticeLang, setNoticeLang] = useState<RecordingNoticeLanguage>(() => noticeLanguageFor(language));
  const [confirmed, setConfirmed] = useState(false);
  const [confirmRepeat, setConfirmRepeat] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const contextKey = `${orgId}:${role}:${isRecorder ? '1' : '0'}:${canAttach ? '1' : '0'}:${meetingId}:${language}`;
  const mountedRef = useRef(true);
  const activeOrgIdRef = useRef(orgId);
  activeOrgIdRef.current = orgId;
  const orgEpochRef = useRef(0);
  const lastOrgIdRef = useRef(orgId);
  const activeContextKeyRef = useRef(contextKey);
  activeContextKeyRef.current = contextKey;
  const contextEpochRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyEpochRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const attachInFlightRef = useRef(false);
  const attachAttemptRef = useRef(0);
  const detachInFlightRef = useRef<Map<string, number>>(new Map());
  const detachAttemptRef = useRef(0);
  const lastContextKeyRef = useRef(contextKey);
  const effectiveFormOpen = formOpen && canAttach && lastContextKeyRef.current === contextKey;

  const isSameOrgCache = (vars: { reqOrgId: string; reqOrgEpoch: number; reqCacheEpoch: number }): boolean => {
    if (getCacheEpoch(queryClient) !== vars.reqCacheEpoch) return false;
    if (mountedRef.current) {
      return activeOrgIdRef.current === vars.reqOrgId && orgEpochRef.current === vars.reqOrgEpoch;
    }
    if (typeof queryClient.getQueryData !== 'function') return false;
    const cachedOrg = queryClient.getQueryData<{ orgId?: string }>(orpc.org.get.queryOptions().queryKey);
    return (cachedOrg?.orgId ?? '') === vars.reqOrgId;
  };

  const isCurrentRequest = (vars: {
    reqOrgId: string;
    reqOrgEpoch: number;
    reqCacheEpoch: number;
    reqContextKey: string;
    reqEpoch: number;
  }): boolean =>
    mountedRef.current &&
    isSameOrgCache(vars) &&
    activeContextKeyRef.current === vars.reqContextKey &&
    contextEpochRef.current === vars.reqEpoch;

  const resetCopyState = () => {
    copyEpochRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      orgEpochRef.current += 1;
      contextEpochRef.current += 1;
      copyEpochRef.current += 1;
      copyInFlightRef.current = false;
      attachAttemptRef.current += 1;
      attachInFlightRef.current = false;
      detachAttemptRef.current += 1;
      detachInFlightRef.current.clear();
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const canFetchTargets = effectiveFormOpen;
  const candidatesQuery = useQuery({
    ...orpc.hr.recruiting.candidates.list.queryOptions({ input: {} }),
    enabled: canFetchTargets && kind === 'interview',
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const employeesQuery = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: {} }),
    enabled: canFetchTargets && kind === 'one_on_one',
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const targetOptions =
    kind === 'interview'
      ? (candidatesQuery.data ?? [])
          .filter((c) => c.erasedAt === null)
          .map((c) => ({ id: c.id, label: c.openingTitle ? `${c.displayName} (${c.openingTitle})` : c.displayName, name: c.displayName }))
      : (employeesQuery.data ?? [])
          .filter((e) => e.displayName !== HR_ERASED_NAME)
          .map((e) => ({ id: e.id, label: e.jobTitle ? `${e.displayName} (${e.jobTitle})` : e.displayName, name: e.displayName }));

  const filteredTargetOptions = filterHrAttachTargets(targetOptions, targetSearch);
  const visibleTargetOptions =
    targetId !== '' && !filteredTargetOptions.some((opt) => opt.id === targetId)
      ? (() => {
          const selected = targetOptions.find((opt) => opt.id === targetId);
          return selected ? [selected, ...filteredTargetOptions] : filteredTargetOptions;
        })()
      : filteredTargetOptions;

  const attach = useMutation({
    mutationFn: (vars: AttachMutationVars) =>
      orpc.meetings.minutesHr.attach.call({
        meetingId: vars.reqMeetingId,
        kind: vars.kind,
        targetId: vars.targetId,
        consentMethod: vars.consentMethod,
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE.version,
        consentSubjectName: vars.consentSubjectName,
        confirmed: true,
        ...(vars.repeat ? { confirmRepeat: true } : {}),
      }),
    onSuccess: async (res, vars) => {
      if (isSameOrgCache(vars)) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: orpc.meetings.minutesHr.list.queryKey({ input: { meetingId: vars.reqMeetingId } }),
          }),
          queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() }),
        ]);
      }
      if (!isCurrentRequest(vars)) return;
      toast(res.replaced ? t('replacedToast') : t('attachedToast'), 'success');
      resetCopyState();
      setFormOpen(false);
      setTargetId('');
      setSubjectName('');
      setTargetSearch('');
      setConfirmed(false);
      setConfirmRepeat(false);
    },
    onError: (err, vars) => {
      if (!isCurrentRequest(vars)) return;
      if (errorCode(err) === 'HR_MINUTES_ALREADY_ATTACHED') {
        setConfirmRepeat(true);
      } else {
        setConfirmRepeat(false);
      }
    },
    onSettled: (_data, _error, vars) => {
      if (attachAttemptRef.current === vars.reqAttempt) {
        attachInFlightRef.current = false;
      }
    },
  });

  const detach = useMutation({
    mutationFn: (vars: DetachMutationVars) =>
      orpc.meetings.minutesHr.detach.call({ meetingId: vars.reqMeetingId, copyId: vars.copyId }),
    onSuccess: async (_res, vars) => {
      if (isSameOrgCache(vars)) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: orpc.meetings.minutesHr.list.queryKey({ input: { meetingId: vars.reqMeetingId } }),
          }),
          queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() }),
        ]);
      }
      if (!isCurrentRequest(vars)) return;
      toast(t('detachedToast'), 'success');
    },
    onSettled: (_data, _error, vars) => {
      if (detachInFlightRef.current.get(vars.copyId) === vars.reqAttempt) {
        detachInFlightRef.current.delete(vars.copyId);
      }
    },
  });

  const attachResetRef = useRef(attach.reset);
  attachResetRef.current = attach.reset;
  const detachResetRef = useRef(detach.reset);
  detachResetRef.current = detach.reset;

  useEffect(() => {
    if (lastContextKeyRef.current === contextKey) return;
    if (lastOrgIdRef.current !== orgId) {
      lastOrgIdRef.current = orgId;
      orgEpochRef.current += 1;
    }
    lastContextKeyRef.current = contextKey;
    contextEpochRef.current += 1;
    copyEpochRef.current += 1;
    copyInFlightRef.current = false;
    attachAttemptRef.current += 1;
    attachInFlightRef.current = false;
    detachAttemptRef.current += 1;
    detachInFlightRef.current.clear();
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setFormOpen(false);
    setKind('interview');
    setTargetId('');
    setSubjectName('');
    setTargetSearch('');
    setConsentMethod('told_at_start');
    setNoticeLang(noticeLanguageFor(language));
    setConfirmed(false);
    setConfirmRepeat(false);
    setCopyState('idle');
    attachResetRef.current();
    detachResetRef.current();
  }, [contextKey, language, orgId]);

  const handleCopyNotice = async () => {
    if (copyInFlightRef.current) return;
    const epoch = copyEpochRef.current + 1;
    copyEpochRef.current = epoch;
    copyInFlightRef.current = true;
    const reqContextKey = activeContextKeyRef.current;
    const reqEpoch = contextEpochRef.current;
    const textToCopy = HR_MINUTES_COPY_NOTICE.text[noticeLang];
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    try {
      const copied = await copyPlainText(textToCopy);
      if (
        !mountedRef.current ||
        copyEpochRef.current !== epoch ||
        activeContextKeyRef.current !== reqContextKey ||
        contextEpochRef.current !== reqEpoch
      ) {
        return;
      }
      setCopyState(copied ? 'copied' : 'failed');
      copyTimerRef.current = setTimeout(() => {
        if (
          !mountedRef.current ||
          copyEpochRef.current !== epoch ||
          activeContextKeyRef.current !== reqContextKey ||
          contextEpochRef.current !== reqEpoch
        ) {
          return;
        }
        setCopyState('idle');
        copyTimerRef.current = null;
      }, copied ? 2500 : 4000);
    } finally {
      if (copyEpochRef.current === epoch) {
        copyInFlightRef.current = false;
      }
    }
  };

  const handleToggleNoticeLang = () => {
    resetCopyState();
    setNoticeLang((cur) => otherNoticeLanguage(cur));
  };

  if (!canSeePanel) return null;

  if (linksQuery.error && !linksData) {
    return (
      <section
        className="space-y-3 border-t pt-4"
        aria-labelledby={headingId}
        data-testid="meeting-hr-attach-panel"
      >
        <div>
          <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
            {t('title')}
          </h3>
          <p className="text-xs text-muted-foreground">{isRecorder ? t('hint') : t('managerHint')}</p>
        </div>
        <LoadError
          error={linksQuery.error}
          refetch={() => linksQuery.refetch()}
          isFetching={linksQuery.isFetching}
        />
      </section>
    );
  }

  if (linksQuery.isPending || !linksData) return null;

  const { enabled, legalSignOffReady, items } = linksData;

  if (!isRecorder && items.length === 0) return null;
  if (isRecorder && (!isManager || !hrInstalled) && items.length === 0) return null;
  if (!hasPublished && items.length === 0) return null;

  const clearStaleAttachFeedback = () => {
    setConfirmRepeat(false);
    if (!attach.isPending && attach.error) {
      attach.reset();
    }
  };

  const handleKindChange = (next: HrMinutesCopyKind) => {
    setKind(next);
    setTargetId('');
    setSubjectName('');
    setTargetSearch('');
    clearStaleAttachFeedback();
  };

  const handleTargetChange = (nextId: string) => {
    setTargetId(nextId);
    clearStaleAttachFeedback();
    const match = nextId ? targetOptions.find((opt) => opt.id === nextId) : undefined;
    setSubjectName(match ? match.name : '');
  };

  const handleSubjectNameChange = (nextName: string) => {
    setSubjectName(nextName);
    clearStaleAttachFeedback();
  };

  const handleConsentMethodChange = (nextMethod: HrMinutesCopyConsentMethod) => {
    setConsentMethod(nextMethod);
    clearStaleAttachFeedback();
  };

  const handleConfirmedChange = (nextConfirmed: boolean) => {
    setConfirmed(nextConfirmed);
    clearStaleAttachFeedback();
  };

  const targetLoadError = kind === 'interview' ? candidatesQuery.error : employeesQuery.error;
  const targetsLoading = kind === 'interview' ? candidatesQuery.isPending : employeesQuery.isPending;
  const activeAttachError =
    attach.error &&
    attach.variables?.reqContextKey === contextKey &&
    attach.variables?.reqEpoch === contextEpochRef.current
      ? attach.error
      : null;
  const activeDetachError =
    detach.error &&
    detach.variables?.reqContextKey === contextKey &&
    detach.variables?.reqEpoch === contextEpochRef.current
      ? detach.error
      : null;
  const hasVisibleSelectedTarget = targetId !== '' && visibleTargetOptions.some((opt) => opt.id === targetId);
  const sanitizedSubjectName = sanitizePdplSubjectName(subjectName);
  const hasValidSubjectName =
    sanitizedSubjectName.length > 0 && sanitizedSubjectName.length <= PDPL_SUBJECT_NAME_MAX_LENGTH;
  const formId = `${baseId}-form`;

  const canSubmit = canAttach && hasVisibleSelectedTarget && hasValidSubjectName && confirmed && !attach.isPending;

  const triggerAttach = (repeat: boolean) => {
    if (
      !canAttach ||
      !hasVisibleSelectedTarget ||
      !hasValidSubjectName ||
      !confirmed ||
      attach.isPending ||
      attachInFlightRef.current
    ) {
      return;
    }
    const reqAttempt = attachAttemptRef.current + 1;
    attachAttemptRef.current = reqAttempt;
    attachInFlightRef.current = true;
    attach.mutate({
      kind,
      targetId,
      consentMethod,
      consentSubjectName: sanitizedSubjectName,
      repeat,
      reqMeetingId: meetingId,
      reqOrgId: activeOrgIdRef.current,
      reqOrgEpoch: orgEpochRef.current,
      reqCacheEpoch: getCacheEpoch(queryClient),
      reqContextKey: activeContextKeyRef.current,
      reqEpoch: contextEpochRef.current,
      reqAttempt,
    });
  };

  const triggerDetach = (copyId: string) => {
    if (detach.isPending || detachInFlightRef.current.size > 0) return;
    const reqAttempt = detachAttemptRef.current + 1;
    detachAttemptRef.current = reqAttempt;
    detachInFlightRef.current.set(copyId, reqAttempt);
    detach.mutate({
      copyId,
      reqMeetingId: meetingId,
      reqOrgId: activeOrgIdRef.current,
      reqOrgEpoch: orgEpochRef.current,
      reqCacheEpoch: getCacheEpoch(queryClient),
      reqContextKey: activeContextKeyRef.current,
      reqEpoch: contextEpochRef.current,
      reqAttempt,
    });
  };

  return (
    <section
      className="space-y-3 border-t pt-4"
      aria-labelledby={headingId}
      data-testid="meeting-hr-attach-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
            {t('title')}
          </h3>
          <p className="text-xs text-muted-foreground">{isRecorder ? t('hint') : t('managerHint')}</p>
        </div>
        {canAttach && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-expanded={effectiveFormOpen}
            aria-controls={formId}
            onClick={() => {
              resetCopyState();
              setFormOpen((v) => !v);
              clearStaleAttachFeedback();
            }}
            data-testid="meeting-hr-attach-open"
          >
            {effectiveFormOpen ? t('closeForm') : t('openButton')}
          </Button>
        )}
      </div>

      {linksQuery.error && (
        <LoadError
          error={linksQuery.error}
          refetch={() => linksQuery.refetch()}
          isFetching={linksQuery.isFetching}
        />
      )}

      {isRecorder && isManager && !isAttendeesOnly && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-hr-attach-visibility-note">
          {t('visibilityNote')}
        </p>
      )}
      {isRecorder && isManager && isAttendeesOnly && !legalSignOffReady && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-hr-attach-legal-note">
          {t('legalPendingNote')}
        </p>
      )}
      {isRecorder && isManager && isAttendeesOnly && legalSignOffReady && !enabled && (
        <p className="text-xs text-muted-foreground" data-testid="meeting-hr-attach-off-note">
          {t('offNote')}
        </p>
      )}

      {effectiveFormOpen && (
        <div id={formId} className="space-y-3 rounded-md border p-3" data-testid="meeting-hr-attach-form">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-kind`}>{t('kindLabel')}</Label>
              <NativeSelect
                id={`${baseId}-kind`}
                value={kind}
                disabled={attach.isPending}
                className="max-md:min-h-11"
                onChange={(ev) => handleKindChange(ev.target.value as HrMinutesCopyKind)}
                data-testid="meeting-hr-attach-kind"
              >
                {HR_MINUTES_COPY_KINDS.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`kinds.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-target`}>{t('targetLabel')}</Label>
              <Label htmlFor={`${baseId}-target-search`} className="sr-only">
                {t('workbench.searchLabel')}
              </Label>
              <Input
                id={`${baseId}-target-search`}
                type="search"
                value={targetSearch}
                disabled={attach.isPending}
                onChange={(ev) => setTargetSearch(ev.target.value)}
                placeholder={t('workbench.searchPlaceholder')}
                className="max-md:min-h-11"
                data-testid="meeting-hr-attach-target-search"
              />
              <NativeSelect
                id={`${baseId}-target`}
                value={targetId}
                disabled={attach.isPending}
                className="max-md:min-h-11"
                onChange={(ev) => handleTargetChange(ev.target.value)}
                data-testid="meeting-hr-attach-target"
              >
                <NativeSelectOption value="">{t('targetPlaceholder')}</NativeSelectOption>
                {visibleTargetOptions.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {targetLoadError ? (
                <ErrorText>{errorMessage(targetLoadError)}</ErrorText>
              ) : targetOptions.length === 0 && !targetsLoading ? (
                <p className="text-xs text-muted-foreground">{t('noTargets')}</p>
              ) : targetSearch.trim() !== '' && filteredTargetOptions.length === 0 ? (
                <p
                  role="status"
                  aria-live="polite"
                  className="text-xs text-muted-foreground"
                  data-testid="meeting-hr-attach-no-match"
                >
                  {t('workbench.noSearchMatch')}
                </p>
              ) : targetSearch.trim() !== '' ? (
                <p
                  role="status"
                  aria-live="polite"
                  className="text-xs text-muted-foreground"
                  data-testid="meeting-hr-attach-match-count"
                >
                  {t('workbench.matchCount', {
                    matched: String(filteredTargetOptions.length),
                    total: String(targetOptions.length),
                  })}
                </p>
              ) : null}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-subject`}>{t('subjectNameLabel')}</Label>
              <Input
                id={`${baseId}-subject`}
                type="text"
                value={subjectName}
                disabled={attach.isPending}
                onChange={(ev) => handleSubjectNameChange(ev.target.value)}
                maxLength={PDPL_SUBJECT_NAME_MAX_LENGTH}
                className="max-md:min-h-11"
                data-testid="meeting-hr-attach-subject"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-method`}>{t('consentMethodLabel')}</Label>
              <NativeSelect
                id={`${baseId}-method`}
                value={consentMethod}
                disabled={attach.isPending}
                className="max-md:min-h-11"
                onChange={(ev) => handleConsentMethodChange(ev.target.value as HrMinutesCopyConsentMethod)}
                data-testid="meeting-hr-attach-method"
              >
                {HR_MINUTES_COPY_CONSENT_METHODS.map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {t(`consentMethods.${m}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">
                {t('noticeTitle', { version: HR_MINUTES_COPY_NOTICE.version })}
              </p>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={() => void handleCopyNotice()}
                  data-testid="meeting-hr-attach-copy-notice"
                >
                  {t('workbench.copyNotice')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={handleToggleNoticeLang}
                  data-testid="meeting-hr-attach-notice-lang"
                >
                  {t('noticeLanguageToggle')} ({otherNoticeLanguage(noticeLang).toUpperCase()})
                </Button>
              </div>
            </div>
            <p className="whitespace-pre-wrap text-muted-foreground" data-testid="meeting-hr-attach-notice-text">
              {HR_MINUTES_COPY_NOTICE.text[noticeLang]}
            </p>
            <p
              role="status"
              aria-live="polite"
              className={copyState === 'idle' ? 'sr-only' : 'text-xs text-foreground'}
              data-testid="meeting-hr-attach-copy-status"
            >
              {copyState === 'copied'
                ? t('workbench.copiedNotice')
                : copyState === 'failed'
                  ? t('workbench.copyFailed')
                  : ''}
            </p>
          </div>

          <label
            className="flex min-h-11 cursor-pointer items-center gap-2 py-2 text-xs text-foreground"
            data-testid="meeting-hr-attach-confirm-label"
          >
            <input
              type="checkbox"
              checked={confirmed}
              disabled={attach.isPending}
              onChange={(ev) => handleConfirmedChange(ev.target.checked)}
              className="size-4 shrink-0"
              data-testid="meeting-hr-attach-confirm-checkbox"
            />
            <span>{t('confirmLabel')}</span>
          </label>

          {confirmRepeat && (
            <Alert data-testid="meeting-hr-attach-repeat-alert">
              <div className="space-y-2">
                <p>{t('repeatPrompt')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="max-md:min-h-11"
                  disabled={!canSubmit}
                  loading={attach.isPending}
                  onClick={() => triggerAttach(true)}
                  data-testid="meeting-hr-attach-repeat-confirm"
                >
                  {t('repeatConfirmButton')}
                </Button>
              </div>
            </Alert>
          )}

          {activeAttachError && errorCode(activeAttachError) !== 'HR_MINUTES_ALREADY_ATTACHED' && (
            <ErrorText>{errorMessage(activeAttachError)}</ErrorText>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              disabled={!canSubmit}
              loading={attach.isPending}
              onClick={() => triggerAttach(false)}
              data-testid="meeting-hr-attach-submit"
            >
              {t('submitButton')}
            </Button>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="space-y-2" data-testid="meeting-hr-attach-links">
          <p className="text-xs font-medium text-foreground">{t('listTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('listNote')}</p>
          <ul className="space-y-2">
            {items.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
                data-testid="meeting-hr-attach-link-row"
              >
                <span className="text-foreground">{t('attachedAt', { at: f.dateTime(item.createdAt) })}</span>
                <ConfirmDialog
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="max-md:min-h-11"
                      loading={detach.isPending && detach.variables?.copyId === item.copyId}
                      disabled={detach.isPending}
                      data-testid="meeting-hr-attach-detach"
                    />
                  }
                  disabled={detach.isPending}
                  title={t('detachAction')}
                  description={t('detachConfirmText')}
                  confirm={t('detachConfirmButton')}
                  cancel={t('cancel')}
                  destructive
                  onConfirm={() => triggerDetach(item.copyId)}
                >
                  {t('detachAction')}
                </ConfirmDialog>
              </li>
            ))}
          </ul>
          {activeDetachError && <ErrorText>{errorMessage(activeDetachError)}</ErrorText>}
        </div>
      )}
    </section>
  );
}
