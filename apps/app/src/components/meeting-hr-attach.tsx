// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): Meeting detail panel for attaching published interview or 1:1
// minutes to an HR candidate or employee record with separate PDPL consent, and for detaching
// existing links. Shows only id-only markers (M6) to owners, admins, and the meeting recorder.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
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
  const [consentMethod, setConsentMethod] = useState<HrMinutesCopyConsentMethod>('told_at_start');
  const [noticeLang, setNoticeLang] = useState<RecordingNoticeLanguage>(() => noticeLanguageFor(language));
  const [confirmed, setConfirmed] = useState(false);
  const [confirmRepeat, setConfirmRepeat] = useState(false);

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

  const attach = useMutation({
    mutationFn: (repeat: boolean) =>
      orpc.meetings.minutesHr.attach.call({
        meetingId,
        kind,
        targetId,
        consentMethod,
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE.version,
        consentSubjectName: subjectName.trim(),
        confirmed: true,
        ...(repeat ? { confirmRepeat: true } : {}),
      }),
    onSuccess: async (res) => {
      toast(res.replaced ? t('replacedToast') : t('attachedToast'), 'success');
      setFormOpen(false);
      setTargetId('');
      setSubjectName('');
      setConfirmed(false);
      setConfirmRepeat(false);
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() });
    },
    onError: (err) => {
      if (errorCode(err) === 'HR_MINUTES_ALREADY_ATTACHED') {
        setConfirmRepeat(true);
      }
    },
  });

  const detach = useMutation({
    mutationFn: (copyId: string) => orpc.meetings.minutesHr.detach.call({ meetingId, copyId }),
    onSuccess: async () => {
      toast(t('detachedToast'), 'success');
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() });
    },
  });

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

  const canSubmit = targetId !== '' && subjectName.trim() !== '' && confirmed && !attach.isPending;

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
            className="min-h-11 sm:min-h-0"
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
        <div className="space-y-3 rounded-md border p-3" data-testid="meeting-hr-attach-form">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-kind`}>{t('kindLabel')}</Label>
              <NativeSelect
                id={`${baseId}-kind`}
                value={kind}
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
              <NativeSelect
                id={`${baseId}-target`}
                value={targetId}
                onChange={(ev) => handleTargetChange(ev.target.value)}
                data-testid="meeting-hr-attach-target"
              >
                <NativeSelectOption value="">{t('targetPlaceholder')}</NativeSelectOption>
                {targetOptions.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {targetLoadError ? (
                <ErrorText>{errorMessage(targetLoadError)}</ErrorText>
              ) : targetOptions.length === 0 && !(kind === 'interview' ? candidatesQuery.isPending : employeesQuery.isPending) ? (
                <p className="text-xs text-muted-foreground">{t('noTargets')}</p>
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
                data-testid="meeting-hr-attach-subject"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-method`}>{t('consentMethodLabel')}</Label>
              <NativeSelect
                id={`${baseId}-method`}
                value={consentMethod}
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
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 sm:min-h-0"
                onClick={() => setNoticeLang((cur) => otherNoticeLanguage(cur))}
                data-testid="meeting-hr-attach-notice-lang"
              >
                {t('noticeLanguageToggle')} ({otherNoticeLanguage(noticeLang).toUpperCase()})
              </Button>
            </div>
            <p className="whitespace-pre-wrap text-muted-foreground" data-testid="meeting-hr-attach-notice-text">
              {HR_MINUTES_COPY_NOTICE.text[noticeLang]}
            </p>
          </div>

          <label className="flex min-h-11 items-start gap-2 text-xs text-foreground sm:min-h-0">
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
                  className="min-h-11 sm:min-h-0"
                  disabled={!canSubmit}
                  loading={attach.isPending}
                  onClick={() => attach.mutate(true)}
                  data-testid="meeting-hr-attach-repeat-confirm"
                >
                  {t('repeatConfirmButton')}
                </Button>
              </div>
            </Alert>
          )}

          {attach.error && errorCode(attach.error) !== 'HR_MINUTES_ALREADY_ATTACHED' && (
            <ErrorText>{errorMessage(attach.error)}</ErrorText>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11 sm:min-h-0"
              disabled={!canSubmit}
              loading={attach.isPending}
              onClick={() => attach.mutate(false)}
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
                  render={<Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-0" />}
                  title={t('detachAction')}
                  description={t('detachConfirmText')}
                  confirm={t('detachConfirmButton')}
                  cancel={t('cancel')}
                  destructive
                  onConfirm={() => detach.mutate(item.copyId)}
                >
                  {t('detachAction')}
                </ConfirmDialog>
              </li>
            ))}
          </ul>
          {detach.error && <ErrorText>{errorMessage(detach.error)}</ErrorText>}
        </div>
      )}
    </section>
  );
}
