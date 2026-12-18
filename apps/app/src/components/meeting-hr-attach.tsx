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
import { copyPlainText, filterHrAttachTargets } from '../lib/meeting-governance-handoffs-workbench.ts';
import { installedModules } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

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
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const role = orgQuery.data?.role;
  const isManager = role === 'owner' || role === 'admin';
  const hrInstalled = hasHrModule();

  const canSeePanel = isRecorder || isManager;
  const linksQuery = useQuery({
    ...orpc.meetings.minutesHr.list.queryOptions({ input: { meetingId } }),
    enabled: canSeePanel,
    refetchOnWindowFocus: false,
  });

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

  const contextKey = `${meetingId}:${language}`;
  const mountedRef = useRef(true);
  const activeContextKeyRef = useRef(contextKey);
  activeContextKeyRef.current = contextKey;
  const contextEpochRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      contextEpochRef.current += 1;
      copyEpochRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const canFetchTargets = formOpen && isRecorder && isManager && hrInstalled;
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
    mutationFn: ({
      repeat,
      reqMeetingId,
    }: {
      repeat: boolean;
      reqMeetingId: string;
      reqContextKey: string;
      reqEpoch: number;
    }) =>
      orpc.meetings.minutesHr.attach.call({
        meetingId: reqMeetingId,
        kind,
        targetId,
        consentMethod,
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE.version,
        consentSubjectName: subjectName.trim(),
        confirmed: true,
        ...(repeat ? { confirmRepeat: true } : {}),
      }),
    onSuccess: async (res, vars) => {
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() });
      if (
        !mountedRef.current ||
        activeContextKeyRef.current !== vars.reqContextKey ||
        contextEpochRef.current !== vars.reqEpoch
      ) {
        return;
      }
      toast(res.replaced ? t('replacedToast') : t('attachedToast'), 'success');
      setFormOpen(false);
      setTargetId('');
      setSubjectName('');
      setTargetSearch('');
      setConfirmed(false);
      setConfirmRepeat(false);
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        activeContextKeyRef.current !== vars.reqContextKey ||
        contextEpochRef.current !== vars.reqEpoch
      ) {
        return;
      }
      if (errorCode(err) === 'HR_MINUTES_ALREADY_ATTACHED') {
        setConfirmRepeat(true);
      }
    },
  });

  const detach = useMutation({
    mutationFn: ({
      copyId,
      reqMeetingId,
    }: {
      copyId: string;
      reqMeetingId: string;
      reqContextKey: string;
      reqEpoch: number;
    }) => orpc.meetings.minutesHr.detach.call({ meetingId: reqMeetingId, copyId }),
    onSuccess: async (_res, vars) => {
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() });
      if (
        !mountedRef.current ||
        activeContextKeyRef.current !== vars.reqContextKey ||
        contextEpochRef.current !== vars.reqEpoch
      ) {
        return;
      }
      toast(t('detachedToast'), 'success');
    },
  });

  const attachResetRef = useRef(attach.reset);
  attachResetRef.current = attach.reset;
  const detachResetRef = useRef(detach.reset);
  detachResetRef.current = detach.reset;

  const lastContextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (lastContextKeyRef.current === contextKey) return;
    lastContextKeyRef.current = contextKey;
    contextEpochRef.current += 1;
    copyEpochRef.current += 1;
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
  }, [contextKey, language]);

  const handleCopyNotice = async () => {
    const epoch = copyEpochRef.current + 1;
    copyEpochRef.current = epoch;
    const reqContextKey = activeContextKeyRef.current;
    const reqEpoch = contextEpochRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const copied = await copyPlainText(HR_MINUTES_COPY_NOTICE.text[noticeLang]);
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
      if (!mountedRef.current || copyEpochRef.current !== epoch) return;
      setCopyState('idle');
      copyTimerRef.current = null;
    }, copied ? 2500 : 4000);
  };

  if (!canSeePanel || linksQuery.isPending || !linksQuery.data) return null;

  const { enabled, legalSignOffReady, items } = linksQuery.data;
  const isAttendeesOnly = visibility === 'attendees';
  const canAttach = isRecorder && isManager && hasPublished && isAttendeesOnly && hrInstalled && enabled && legalSignOffReady;

  if (!isRecorder && items.length === 0) return null;
  if (isRecorder && (!isManager || !hrInstalled) && items.length === 0) return null;
  if (!hasPublished && items.length === 0) return null;

  const handleKindChange = (next: HrMinutesCopyKind) => {
    setKind(next);
    setTargetId('');
    setSubjectName('');
    setTargetSearch('');
    setConfirmRepeat(false);
    attach.reset();
  };

  const handleTargetChange = (nextId: string) => {
    setTargetId(nextId);
    setConfirmRepeat(false);
    attach.reset();
    const match = nextId ? targetOptions.find((opt) => opt.id === nextId) : undefined;
    setSubjectName(match ? match.name : '');
  };

  const targetLoadError = kind === 'interview' ? candidatesQuery.error : employeesQuery.error;
  const targetsLoading = kind === 'interview' ? candidatesQuery.isPending : employeesQuery.isPending;
  const activeAttachError = attach.error && attach.variables?.reqContextKey === contextKey ? attach.error : null;
  const activeDetachError = detach.error && detach.variables?.reqContextKey === contextKey ? detach.error : null;
  const hasVisibleSelectedTarget = targetId !== '' && visibleTargetOptions.some((opt) => opt.id === targetId);
  const formId = `${baseId}-form`;

  const canSubmit = hasVisibleSelectedTarget && subjectName.trim() !== '' && confirmed && !attach.isPending;

  return (
    <section className="space-y-3 border-t pt-4" data-testid="meeting-hr-attach-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-medium text-muted-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{isRecorder ? t('hint') : t('managerHint')}</p>
        </div>
        {canAttach && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-expanded={formOpen}
            aria-controls={formId}
            onClick={() => {
              setFormOpen((v) => !v);
              setConfirmRepeat(false);
              attach.reset();
            }}
            data-testid="meeting-hr-attach-open"
          >
            {formOpen ? t('closeForm') : t('openButton')}
          </Button>
        )}
      </div>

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

      {formOpen && canAttach && (
        <div id={formId} className="space-y-3 rounded-md border p-3" data-testid="meeting-hr-attach-form">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-kind`}>{t('kindLabel')}</Label>
              <NativeSelect
                id={`${baseId}-kind`}
                value={kind}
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
                onChange={(ev) => setTargetSearch(ev.target.value)}
                placeholder={t('workbench.searchPlaceholder')}
                className="max-md:min-h-11"
                data-testid="meeting-hr-attach-target-search"
              />
              <NativeSelect
                id={`${baseId}-target`}
                value={targetId}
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
                <p role="status" className="text-xs text-muted-foreground" data-testid="meeting-hr-attach-no-match">
                  {t('workbench.noSearchMatch')}
                </p>
              ) : targetSearch.trim() !== '' ? (
                <p role="status" className="text-xs text-muted-foreground" data-testid="meeting-hr-attach-match-count">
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
                value={subjectName}
                onChange={(ev) => setSubjectName(ev.target.value)}
                maxLength={200}
                className="max-md:min-h-11"
                data-testid="meeting-hr-attach-subject"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-method`}>{t('consentMethodLabel')}</Label>
              <NativeSelect
                id={`${baseId}-method`}
                value={consentMethod}
                className="max-md:min-h-11"
                onChange={(ev) => setConsentMethod(ev.target.value as HrMinutesCopyConsentMethod)}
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
                  onClick={() => setNoticeLang((cur) => otherNoticeLanguage(cur))}
                  data-testid="meeting-hr-attach-notice-lang"
                >
                  {t('noticeLanguageToggle')} ({otherNoticeLanguage(noticeLang).toUpperCase()})
                </Button>
              </div>
            </div>
            <p className="whitespace-pre-wrap text-muted-foreground" data-testid="meeting-hr-attach-notice-text">
              {HR_MINUTES_COPY_NOTICE.text[noticeLang]}
            </p>
            {copyState !== 'idle' && (
              <p role="status" aria-live="polite" className="text-xs text-foreground" data-testid="meeting-hr-attach-copy-status">
                {copyState === 'copied' ? t('workbench.copiedNotice') : t('workbench.copyFailed')}
              </p>
            )}
          </div>

          <label className="flex max-md:min-h-11 items-start gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(ev) => setConfirmed(ev.target.checked)}
              className="mt-0.5 size-4"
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
                  onClick={() =>
                    attach.mutate({
                      repeat: true,
                      reqMeetingId: meetingId,
                      reqContextKey: contextKey,
                      reqEpoch: contextEpochRef.current,
                    })
                  }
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
              onClick={() =>
                attach.mutate({
                  repeat: false,
                  reqMeetingId: meetingId,
                  reqContextKey: contextKey,
                  reqEpoch: contextEpochRef.current,
                })
              }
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
                  onConfirm={() => {
                    if (detach.isPending) return;
                    detach.mutate({
                      copyId: item.copyId,
                      reqMeetingId: meetingId,
                      reqContextKey: contextKey,
                      reqEpoch: contextEpochRef.current,
                    });
                  }}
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
