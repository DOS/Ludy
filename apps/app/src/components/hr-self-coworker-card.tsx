// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 6A self-service request drafting and cited HR policy Q&A panel on /hr/my (#4526).
// Keeps 100% deterministic parity when AI is off, marks every draft as tainted [AI Draft],
// never submits requests without explicit user confirmation, and links only verified Notes citations.
import { useMutation } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  HrAttendanceCorrectionKind,
  HrEmploymentLetterKind,
  HrLeaveRequestKind,
  HrOvertimeDayType,
  HrProfileChangeKind,
  HrSalaryAdvanceReasonKind,
  HrSelfPolicyQaResult,
  HrSelfRequestDraftResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ErrorText } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg } from '../lib/api.ts';
import { useHrCurrency } from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';

export interface HrSelfLeavePrefill {
  startOn: string;
  endOn: string;
  kind: HrLeaveRequestKind;
  days: string;
  reason: string;
}

export interface HrSelfOvertimePrefill {
  workDate: string;
  hours: string;
  dayType: HrOvertimeDayType;
  isNight: boolean;
  creditToCompOff: boolean;
  reason: string;
}

export interface HrSelfCorrectionPrefill {
  attendanceDate: string;
  kind: HrAttendanceCorrectionKind;
  requestedCheckIn: string;
  requestedCheckOut: string;
  reason: string;
}

export interface HrSelfSalaryAdvancePrefill {
  month: string;
  amount: string;
  installmentMonths: number;
  advanceReasonKind: HrSalaryAdvanceReasonKind;
  reason: string;
}

export interface HrSelfProfileChangeDraftPrefill {
  requestKind: HrProfileChangeKind;
  reason?: string;
}

export interface HrSelfEmploymentLetterDraftPrefill {
  letterKind: HrEmploymentLetterKind;
  includeSalary: boolean;
  purpose?: string;
}

export interface HrSelfCoworkerCardProps {
  linked: boolean;
  onApplyLeave: (draft: HrSelfLeavePrefill) => void;
  onApplyOvertime: (draft: HrSelfOvertimePrefill) => void;
  onApplyCorrection?: (draft: HrSelfCorrectionPrefill) => void;
  onApplySalaryAdvance?: (draft: HrSelfSalaryAdvancePrefill) => void;
  onApplyProfileChange?: (draft: HrSelfProfileChangeDraftPrefill) => void;
  onApplyEmploymentLetter?: (draft: HrSelfEmploymentLetterDraftPrefill) => void;
  initialDraftResult?: HrSelfRequestDraftResult | null;
  initialQaResult?: HrSelfPolicyQaResult | null;
}

export function HrSelfCoworkerCard({
  linked,
  onApplyLeave,
  onApplyOvertime,
  onApplyCorrection,
  onApplySalaryAdvance,
  onApplyProfileChange,
  onApplyEmploymentLetter,
  initialDraftResult = null,
  initialQaResult = null,
}: HrSelfCoworkerCardProps) {
  const t = useTranslations('hrMy.coworker');
  const tLeave = useTranslations('hrMy.leave');
  const tOt = useTranslations('hrMy.overtime');
  const tCorr = useTranslations('hrMy.attendance.corrections');
  const tProfileLetters = useTranslations('hrMy.profileLetters');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const isVndOrg = orgCurrency === 'VND';
  const { locale } = useLocaleSetting();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const slug = params?.slug || getCurrentOrg() || '';

  const [draftText, setDraftText] = useState('');
  const [draftEntry, setDraftEntry] = useState<{
    orgSlug: string;
    text: string | null;
    result: HrSelfRequestDraftResult;
  } | null>(() => (initialDraftResult ? { orgSlug: slug, text: null, result: initialDraftResult } : null));
  const [appliedHint, setAppliedHint] = useState(false);

  const [questionText, setQuestionText] = useState('');
  const [qaEntry, setQaEntry] = useState<{
    orgSlug: string;
    result: HrSelfPolicyQaResult;
  } | null>(() => (initialQaResult ? { orgSlug: slug, result: initialQaResult } : null));

  const draftMut = useMutation({
    mutationFn: ({ text }: { text: string; orgSlug: string }) =>
      client.hr.self.requestDraft({
        text,
        lang: locale,
      }),
    onSuccess: (res, vars) => {
      setDraftEntry({ orgSlug: vars.orgSlug, text: vars.text, result: res });
      setAppliedHint(false);
    },
    onError: () => {
      setDraftEntry(null);
      setAppliedHint(false);
    },
  });

  const qaMut = useMutation({
    mutationFn: ({ question }: { question: string; orgSlug: string }) =>
      client.hr.self.policyQa({
        question,
        lang: locale,
        limit: 5,
      }),
    onSuccess: (res, vars) => {
      setQaEntry({ orgSlug: vars.orgSlug, result: res });
    },
    onError: () => {
      setQaEntry(null);
    },
  });

  const draftResult =
    draftEntry &&
    draftEntry.orgSlug === slug &&
    (draftEntry.text === null || draftEntry.text === draftText.trim())
      ? draftEntry.result
      : null;
  const qaResult = qaEntry && qaEntry.orgSlug === slug ? qaEntry.result : null;

  const handleDraftSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const cleaned = draftText.trim();
    if (!cleaned || draftMut.isPending) return;
    setDraftEntry(null);
    setAppliedHint(false);
    draftMut.mutate({ text: cleaned, orgSlug: slug });
  };

  const handleQaSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const cleaned = questionText.trim();
    if (!cleaned || qaMut.isPending) return;
    qaMut.mutate({ question: cleaned, orgSlug: slug });
  };

  const shownCitations =
    qaResult && qaResult.citations.length > 0 ? qaResult.citations : qaResult?.matches ?? [];

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="hr-my-ly-card">
      <div>
        <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
      </div>

      <div className={linked ? 'grid gap-4 lg:grid-cols-2' : 'grid gap-4'}>
        {linked && (
          <section
            className="space-y-3 rounded-lg border p-3"
            aria-label={t('draft.heading')}
            data-testid="hr-my-ly-draft-section"
          >
            <h3 className="text-sm font-medium text-foreground">{t('draft.heading')}</h3>
            <form onSubmit={handleDraftSubmit} className="space-y-2">
              <div className="space-y-1">
                <Label htmlFor="hr-my-ly-draft-input">{t('draft.inputLabel')}</Label>
                <Input
                  id="hr-my-ly-draft-input"
                  className={PHONE_INPUT_TARGET}
                  maxLength={1000}
                  placeholder={t('draft.inputPlaceholder')}
                  value={draftText}
                  onChange={(ev) => {
                    setDraftText(ev.target.value);
                    setDraftEntry(null);
                    setAppliedHint(false);
                    draftMut.reset();
                  }}
                  data-testid="hr-my-ly-draft-input"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="submit"
                  className={PHONE_TARGET}
                  loading={draftMut.isPending}
                  disabled={!draftText.trim() || draftMut.isPending}
                  data-testid="hr-my-ly-draft-btn"
                >
                  {draftMut.isPending ? t('draft.submitting') : t('draft.submit')}
                </Button>
                {(draftResult !== null || draftText.length > 0) && (
                  <Button
                    type="button"
                    variant="ghost"
                    className={PHONE_TARGET}
                    disabled={draftMut.isPending}
                    onClick={() => {
                      setDraftText('');
                      setDraftEntry(null);
                      setAppliedHint(false);
                      draftMut.reset();
                    }}
                    data-testid="hr-my-ly-draft-clear"
                  >
                    {t('draft.clear')}
                  </Button>
                )}
              </div>
              <p className="text-xs text-subtle-foreground">{t('draft.safetyNote')}</p>
            </form>

            {draftMut.error && <ErrorText>{errorMessage(draftMut.error)}</ErrorText>}

            {draftResult && (
              <div
                className="space-y-2.5 rounded-md border border-proposal/40 bg-proposal/5 p-3 text-sm"
                aria-live="polite"
                data-testid="hr-my-ly-draft-preview"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="proposal" data-testid="hr-my-ly-draft-badge">
                    {t('draft.aiDraftBadge')}
                  </Badge>
                  {draftResult.source === 'deterministic' && (
                    <span className="text-xs text-muted-foreground" data-testid="hr-my-ly-draft-ai-off">
                      {t('draft.deterministicNotice')}
                    </span>
                  )}
                </div>

                {draftResult.draft.kind === 'leave' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2">
                      <p className="font-medium text-foreground">{t('draft.previewLeaveTitle')}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
                        <span>
                          {t('draft.previewDates', {
                            start: f.date(d.startOn),
                            end: f.date(d.endOn),
                            days: d.days,
                          })}
                        </span>
                        <Badge variant="outline">{tLeave(`kinds.${d.leaveKind}`)}</Badge>
                        {d.leaveKind === 'comp_off' && (
                          <Badge variant="brand" data-testid="hr-my-ly-compoff-leave-chip">
                            {t('draft.compOffLeaveChip')}
                          </Badge>
                        )}
                        {d.halfDaySession && (
                          <Badge variant="secondary" data-testid="hr-my-ly-half-day-session">
                            {t(d.halfDaySession === 'morning' ? 'draft.halfDayMorning' : 'draft.halfDayAfternoon')}
                          </Badge>
                        )}
                        {(d.excludedHolidayCount ?? 0) > 0 && (
                          <Badge variant="outline" data-testid="hr-my-ly-excluded-holidays-chip">
                            {t('draft.excludedHolidayChip', { count: String(d.excludedHolidayCount ?? 0) })}
                          </Badge>
                        )}
                      </div>
                      {(d.warnings?.length ?? 0) > 0 && (
                        <ul className="list-disc pl-4 text-xs text-warning space-y-0.5" data-testid="hr-my-ly-leave-warnings">
                          {d.warnings?.map((w) => (
                            <li key={w}>{w}</li>
                          ))}
                        </ul>
                      )}
                      {d.reason && (
                        <p className="text-xs text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.reason })}
                        </p>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => {
                          onApplyLeave({
                            startOn: d.startOn,
                            endOn: d.endOn,
                            kind: d.leaveKind,
                            days: d.days,
                            reason: d.reason,
                          });
                          setAppliedHint(true);
                        }}
                        data-testid="hr-my-ly-apply-leave"
                      >
                        {t('draft.applyLeave')}
                      </Button>
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'overtime' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2">
                      <p className="font-medium text-foreground">{t('draft.previewOvertimeTitle')}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
                        <span>
                          {t('draft.previewOvertimeMeta', {
                            date: f.date(d.workDate),
                            hours: d.hours,
                            dayType: tOt(`dayTypes.${d.dayType}`),
                          })}
                        </span>
                        {d.isNight && <Badge variant="secondary">{t('draft.nightShiftChip')}</Badge>}
                        {d.creditToCompOff && (
                          <Badge variant="brand" data-testid="hr-my-ly-compoff-chip">
                            {t('draft.compOffChip')}
                          </Badge>
                        )}
                        {d.capStatus === 'exceeded' && (
                          <Badge variant="destructive" data-testid="hr-my-ly-ot-cap-exceeded">
                            {t('draft.otCapExceededChip')}
                          </Badge>
                        )}
                        {d.capStatus === 'near_cap' && (
                          <Badge variant="warning" data-testid="hr-my-ly-ot-cap-near">
                            {t('draft.otCapNearChip')}
                          </Badge>
                        )}
                        {d.compensatoryOverlap && (
                          <Badge variant="warning" data-testid="hr-my-ly-comp-workday-chip">
                            {t('draft.compWorkdayChip')}
                          </Badge>
                        )}
                      </div>
                      {(d.warnings?.length ?? 0) > 0 && (
                        <ul className="list-disc pl-4 text-xs text-warning space-y-0.5" data-testid="hr-my-ly-ot-warnings">
                          {d.warnings?.map((w) => (
                            <li key={w}>{w}</li>
                          ))}
                        </ul>
                      )}
                      {d.reason && (
                        <p className="text-xs text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.reason })}
                        </p>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => {
                          onApplyOvertime({
                            workDate: d.workDate,
                            hours: d.hours,
                            dayType: d.dayType,
                            isNight: d.isNight,
                            creditToCompOff: d.creditToCompOff,
                            reason: d.reason,
                          });
                          setAppliedHint(true);
                        }}
                        data-testid="hr-my-ly-apply-ot"
                      >
                        {t('draft.applyOvertime')}
                      </Button>
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'attendance_correction' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2" data-testid="hr-my-ly-draft-correction">
                      <p className="font-medium text-foreground">{t('draft.previewCorrectionTitle')}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
                        <span>
                          {t('draft.previewCorrectionMeta', {
                            date: f.date(d.attendanceDate),
                            kind: tCorr(`kinds.${d.correctionKind}`),
                          })}
                        </span>
                        {(d.requestedCheckInTime || d.requestedCheckOutTime) && (
                          <Badge variant="secondary" className="tabular-nums">
                            {d.requestedCheckInTime ?? '--:--'} - {d.requestedCheckOutTime ?? '--:--'}
                          </Badge>
                        )}
                      </div>
                      {d.reason && (
                        <p className="text-xs text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.reason })}
                        </p>
                      )}
                      {onApplyCorrection && (
                        <Button
                          type="button"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            onApplyCorrection({
                              attendanceDate: d.attendanceDate,
                              kind: d.correctionKind,
                              requestedCheckIn: d.requestedCheckInTime ?? '',
                              requestedCheckOut: d.requestedCheckOutTime ?? '',
                              reason: d.reason,
                            });
                            setAppliedHint(true);
                          }}
                          data-testid="hr-my-ly-apply-correction"
                        >
                          {t('draft.applyCorrection')}
                        </Button>
                      )}
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'salary_advance' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2" data-testid="hr-my-ly-draft-salary-advance">
                      <p className="font-medium text-foreground">{t('draft.previewSalaryAdvanceTitle')}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-foreground">
                        <span>
                          {isVndOrg
                            ? t('draft.previewSalaryAdvanceMeta', {
                                month: d.month,
                                amount: f.money(d.amount, 'VND'),
                                months: String(d.installmentMonths),
                              })
                            : t('draft.previewSalaryAdvanceMetaNoAmount', {
                                month: d.month,
                                months: String(d.installmentMonths),
                              })}
                        </span>
                        {d.advanceReasonKind === 'civic_duty' && (
                          <Badge variant="brand" data-testid="hr-my-ly-civic-duty-chip">
                            {t('draft.civicDutyChip')}
                          </Badge>
                        )}
                      </div>
                      {d.reason && (
                        <p className="text-xs text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.reason })}
                        </p>
                      )}
                      {onApplySalaryAdvance && (
                        <Button
                          type="button"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            onApplySalaryAdvance({
                              month: d.month,
                              amount: isVndOrg ? d.amount : '',
                              installmentMonths: d.installmentMonths,
                              advanceReasonKind: d.advanceReasonKind,
                              reason: d.reason,
                            });
                            setAppliedHint(true);
                          }}
                          data-testid="hr-my-ly-apply-salary-advance"
                        >
                          {t('draft.applySalaryAdvance')}
                        </Button>
                      )}
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'profile_change' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2 text-xs" data-testid="hr-my-ly-draft-profile-change">
                      <p className="font-medium text-foreground">{t('draft.previewProfileChangeTitle')}</p>
                      <div className="flex flex-wrap gap-1.5">
                        <Badge variant="outline">{tProfileLetters(`kinds.${d.requestKind}`)}</Badge>
                        {d.proposedBankName && <Badge variant="secondary">{d.proposedBankName}</Badge>}
                      </div>
                      {d.reason && (
                        <p className="text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.reason })}
                        </p>
                      )}
                      {onApplyProfileChange && (
                        <Button
                          type="button"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            onApplyProfileChange({
                              requestKind: d.requestKind,
                              ...(d.reason ? { reason: d.reason } : {}),
                            });
                            setAppliedHint(true);
                          }}
                          data-testid="hr-my-ly-apply-profile-change"
                        >
                          {t('draft.applyProfileChange')}
                        </Button>
                      )}
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'employment_letter' && (() => {
                  const d = draftResult.draft;
                  return (
                    <div className="space-y-2 text-xs" data-testid="hr-my-ly-draft-employment-letter">
                      <p className="font-medium text-foreground">{t('draft.previewEmploymentLetterTitle')}</p>
                      <div className="flex flex-wrap gap-1.5">
                        <Badge variant="outline">{tProfileLetters(`letterKinds.${d.letterKind}`)}</Badge>
                        {d.includeSalary && (
                          <Badge variant="secondary">{tProfileLetters('salaryIncludedBadge')}</Badge>
                        )}
                      </div>
                      {(d.purpose || d.reason) && (
                        <p className="text-subtle-foreground">
                          {t('draft.reasonLabel', { reason: d.purpose || d.reason })}
                        </p>
                      )}
                      {onApplyEmploymentLetter && (
                        <Button
                          type="button"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => {
                            const purpose = d.purpose || d.reason;
                            onApplyEmploymentLetter({
                              letterKind: d.letterKind,
                              includeSalary: d.includeSalary,
                              ...(purpose ? { purpose } : {}),
                            });
                            setAppliedHint(true);
                          }}
                          data-testid="hr-my-ly-apply-employment-letter"
                        >
                          {t('draft.applyEmploymentLetter')}
                        </Button>
                      )}
                    </div>
                  );
                })()}

                {draftResult.draft.kind === 'business_trip_unsupported' && (
                  <div className="space-y-1 text-xs" data-testid="hr-my-ly-draft-trip-hint">
                    <p className="font-medium text-foreground">{draftResult.draft.hint}</p>
                    {draftResult.draft.destination && (
                      <p className="text-subtle-foreground">
                        {t('draft.tripDestination', { destination: draftResult.draft.destination })}
                      </p>
                    )}
                    {draftResult.draft.startOn && draftResult.draft.endOn && (
                      <p className="text-subtle-foreground">
                        {t('draft.tripDates', {
                          start: f.date(draftResult.draft.startOn),
                          end: f.date(draftResult.draft.endOn),
                        })}
                      </p>
                    )}
                  </div>
                )}

                {draftResult.draft.kind === 'unknown' && (
                  <p className="text-xs text-muted-foreground" data-testid="hr-my-ly-draft-unknown-hint">
                    {draftResult.draft.hint}
                  </p>
                )}

                {appliedHint && (
                  <p className="text-xs font-medium text-foreground" data-testid="hr-my-ly-draft-applied">
                    {t('draft.appliedToast')}
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        <section
          className="space-y-3 rounded-lg border p-3"
          aria-label={t('qa.heading')}
          data-testid="hr-my-ly-qa-section"
        >
          <h3 className="text-sm font-medium text-foreground">{t('qa.heading')}</h3>
          <form onSubmit={handleQaSubmit} className="space-y-2">
            <div className="space-y-1">
              <Label htmlFor="hr-my-ly-qa-input">{t('qa.inputLabel')}</Label>
              <Input
                id="hr-my-ly-qa-input"
                className={PHONE_INPUT_TARGET}
                maxLength={500}
                placeholder={t('qa.inputPlaceholder')}
                value={questionText}
                onChange={(ev) => setQuestionText(ev.target.value)}
                data-testid="hr-my-ly-qa-input"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                variant="outline"
                className={PHONE_TARGET}
                loading={qaMut.isPending}
                disabled={!questionText.trim() || qaMut.isPending}
                data-testid="hr-my-ly-qa-btn"
              >
                {qaMut.isPending ? t('qa.submitting') : t('qa.submit')}
              </Button>
              {(qaResult !== null || questionText.length > 0) && (
                <Button
                  type="button"
                  variant="ghost"
                  className={PHONE_TARGET}
                  disabled={qaMut.isPending}
                  onClick={() => {
                    setQuestionText('');
                    setQaEntry(null);
                    qaMut.reset();
                  }}
                  data-testid="hr-my-ly-qa-clear"
                >
                  {t('qa.clear')}
                </Button>
              )}
            </div>
          </form>

          {qaMut.error && <ErrorText>{errorMessage(qaMut.error)}</ErrorText>}

          {qaResult && (
            <div className="space-y-2.5" aria-live="polite" data-testid="hr-my-ly-qa-result">
              {!qaResult.notesAvailable ? (
                <Alert data-testid="hr-my-ly-qa-notes-off">
                  <AlertDescription>{t('qa.notesOffNotice')}</AlertDescription>
                </Alert>
              ) : qaResult.matches.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="hr-my-ly-qa-empty">
                  {t('qa.noMatchesNotice')}
                </p>
              ) : (
                <>
                  {qaResult.answer !== null ? (
                    <div className="space-y-2 rounded-md border bg-muted/40 p-3">
                      <Badge variant="proposal" data-testid="hr-my-ly-qa-badge">
                        {t('qa.aiAnswerBadge')}
                      </Badge>
                      <p className="text-sm text-foreground" data-testid="hr-my-ly-qa-answer">
                        {qaResult.answer}
                      </p>
                      <p className="text-xs text-subtle-foreground" data-testid="hr-my-ly-qa-disclaimer">
                        {t('qa.aiDisclaimer')}
                      </p>
                    </div>
                  ) : (
                    <Alert data-testid="hr-my-ly-qa-ai-off-notice">
                      <AlertDescription>
                        {qaResult.aiStatus === 'refused' ? t('qa.refusedNotice') : t('qa.aiOffNotice')}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="space-y-1.5" data-testid="hr-my-ly-qa-citations">
                    <p className="text-xs font-medium text-muted-foreground">
                      {qaResult.answer !== null
                        ? t('qa.citationsTitle', { count: String(shownCitations.length) })
                        : t('qa.matchesTitle', { count: String(shownCitations.length) })}
                    </p>
                    {shownCitations.map((cite, idx) => (
                      <div
                        key={`${cite.noteId}-${idx}`}
                        className="flex flex-col gap-1.5 rounded-md border bg-background p-2.5 sm:flex-row sm:items-start sm:justify-between"
                        data-testid="hr-my-ly-citation-row"
                      >
                        <div className="min-w-0 space-y-1">
                          <Link
                            to="/$slug/notes"
                            params={{ slug }}
                            search={{ note: cite.noteId }}
                            className={`${PHONE_TARGET} inline-flex items-center rounded-sm text-xs font-semibold text-link underline underline-offset-4 hover:opacity-80`}
                            data-testid={`hr-my-ly-citation-link-${cite.noteId}`}
                          >
                            {cite.title}
                          </Link>
                          <p className="text-xs text-muted-foreground">{cite.excerpt}</p>
                        </div>
                        <Link
                          to="/$slug/notes"
                          params={{ slug }}
                          search={{ note: cite.noteId }}
                          className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} shrink-0 max-md:min-h-11`}
                          data-testid={`hr-my-ly-citation-open-${cite.noteId}`}
                        >
                          {t('qa.openNote')}
                        </Link>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}
