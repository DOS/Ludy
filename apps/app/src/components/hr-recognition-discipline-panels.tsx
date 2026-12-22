// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11D (#6516, S11-4) UI panels for /hr/employees and /hr/my:
// - HrRecognitionDisciplineWorkspace: org-wide recognition, peer kudos & Labor Code Arts. 122-126 discipline ledger
// - HrEmployeeRecognitionDisciplinePanel: per-employee recognition/discipline panel + Ly procedural/note helper
// - HrSelfRecognitionDisciplineCard: /hr/my own records + peer kudos feed + send kudos form
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_DISCIPLINE_FORMS,
  HR_RECOGNITION_DISCIPLINE_AI_MODES,
  HR_RECOGNITION_DISCIPLINE_KINDS,
  HR_RECOG_DISC_HEARING_REF_MAX,
  HR_RECOG_DISC_REVOKE_REASON_MAX,
  HR_RECOG_DISC_SUMMARY_MAX,
  HR_RECOG_DISC_TITLE_MAX,
  vietnamToday,
  type HrDisciplineForm,
  type HrEmployeeSummary,
  type HrRecognitionDisciplineAiMode,
  type HrRecognitionDisciplineKind,
  type HrRecognitionDisciplineListResult,
  type HrRecognitionDisciplineStatus,
  type HrRecognitionDisciplineSummaryResult,
  type HrRecognitionDisciplineView,
  type HrSelfRecognitionDisciplineResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, TableSkeleton } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';

type LedgerFilter = 'all' | 'recognition' | 'kudos' | 'discipline' | 'expungementDueSoon';

const KIND_BADGE_VARIANT: Record<
  HrRecognitionDisciplineKind,
  'success' | 'secondary' | 'warning'
> = {
  recognition: 'success',
  kudos: 'secondary',
  discipline: 'warning',
};

const STATUS_BADGE_VARIANT: Record<
  HrRecognitionDisciplineStatus,
  'success' | 'secondary' | 'outline'
> = {
  active: 'success',
  expunged: 'secondary',
  revoked: 'outline',
};

function currentMonthVn(): string {
  return vietnamToday().slice(0, 7);
}

function ExpungementMeta({
  item,
  expungeLabel,
  dueSoonLabel,
  readyLabel,
}: {
  item: HrRecognitionDisciplineView;
  expungeLabel: string | null;
  dueSoonLabel: string | null;
  readyLabel: string;
}) {
  if (item.entryKind !== 'discipline') return null;
  if (item.status === 'expunged' && item.expungedAt) {
    return (
      <span className="text-xs text-subtle-foreground tabular-nums">
        {expungeLabel}
      </span>
    );
  }
  if (item.status !== 'active' || !item.expungedAfterOn) return null;
  const days = item.daysUntilExpungement;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {expungeLabel && <span className="text-xs text-subtle-foreground tabular-nums">{expungeLabel}</span>}
      {days !== null && days <= 0 ? (
        <Badge variant="warning" data-testid="hr-rd-expunge-ready-badge">
          {readyLabel}
        </Badge>
      ) : (
        item.expungementDueSoon &&
        dueSoonLabel && (
          <Badge variant="warning" data-testid="hr-rd-expunge-soon-badge">
            {dueSoonLabel}
          </Badge>
        )
      )}
    </div>
  );
}

function RecognitionDisciplineForm({
  employeeOptions,
  fixedEmployeeId,
  onDone,
  onCancel,
}: {
  employeeOptions?: readonly HrEmployeeSummary[];
  fixedEmployeeId?: string;
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const t = useTranslations('hrEmployees.recognitionDiscipline');
  const orgCurrency = useHrCurrency();
  const { locale } = useLocaleSetting();
  const today = vietnamToday();
  const [employeeId, setEmployeeId] = useState(fixedEmployeeId ?? employeeOptions?.[0]?.id ?? '');
  const [entryKind, setEntryKind] = useState<HrRecognitionDisciplineKind>('recognition');
  const [disciplineForm, setDisciplineForm] = useState<HrDisciplineForm>('khien_trach');
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [issuedOn, setIssuedOn] = useState(today);
  const [hearingHeldOn, setHearingHeldOn] = useState('');
  const [hearingReference, setHearingReference] = useState('');
  const [spotBonusAmount, setSpotBonusAmount] = useState('');
  const [adjustmentMonth, setAdjustmentMonth] = useState(currentMonthVn());
  const [createPayrollAdjustment, setCreatePayrollAdjustment] = useState(false);

  const isDiscipline = entryKind === 'discipline';
  const invalidHearingDate = Boolean(isDiscipline && hearingHeldOn && issuedOn && hearingHeldOn > issuedOn);
  const parsedSpotBonus =
    spotBonusAmount.trim() === '' ? '' : normalizeHrCurrencyInput(spotBonusAmount, orgCurrency, locale, 2);
  const spotBonusValid =
    spotBonusAmount.trim() === '' || (parsedSpotBonus !== '' && !/^0+(?:\.0+)?$/.test(parsedSpotBonus));
  const hasBonus = Boolean(!isDiscipline && parsedSpotBonus !== '' && spotBonusValid);
  const canSubmit =
    Boolean(title.trim()) &&
    Boolean(issuedOn) &&
    Boolean(employeeId) &&
    !invalidHearingDate &&
    (isDiscipline ||
      (spotBonusValid &&
        (!createPayrollAdjustment || (hasBonus && /^\d{4}-(0[1-9]|1[0-2])$/.test(adjustmentMonth.trim())))));

  const saveMut = useMutation({
    mutationFn: async () => {
      const cleanSummary = summary.trim() ? summary.trim() : null;
      if (isDiscipline) {
        return client.hr.recognitionDiscipline.create({
          employeeId,
          entryKind: 'discipline',
          disciplineForm,
          title: title.trim(),
          summary: cleanSummary,
          issuedOn,
          hearingHeldOn: hearingHeldOn.trim() ? hearingHeldOn.trim() : null,
          hearingReference: hearingReference.trim() ? hearingReference.trim() : null,
        });
      }
      return client.hr.recognitionDiscipline.create({
        employeeId,
        entryKind,
        title: title.trim(),
        summary: cleanSummary,
        issuedOn,
        spotBonusAmount: parsedSpotBonus || null,
        adjustmentMonth: parsedSpotBonus ? adjustmentMonth.trim() : null,
        createPayrollAdjustment: Boolean(parsedSpotBonus && createPayrollAdjustment),
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onDone();
    },
  });

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSubmit || saveMut.isPending) return;
    saveMut.mutate();
  };

  const formId = fixedEmployeeId ?? 'org';

  return (
    <form
      className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-3"
      onSubmit={handleSubmit}
      data-testid="hr-rd-form"
    >
      {!fixedEmployeeId && employeeOptions && (
        <div className="space-y-1">
          <Label htmlFor={`hr-rd-emp-${formId}`}>{t('employeeLabel')}</Label>
          <NativeSelect
            id={`hr-rd-emp-${formId}`}
            className={PHONE_TARGET}
            value={employeeId}
            onChange={(ev) => setEmployeeId(ev.target.value)}
            data-testid="hr-rd-employee"
          >
            {employeeOptions.map((emp) => (
              <NativeSelectOption key={emp.id} value={emp.id}>
                {emp.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      <div className="space-y-1">
        <Label htmlFor={`hr-rd-kind-${formId}`}>{t('kindLabel')}</Label>
        <NativeSelect
          id={`hr-rd-kind-${formId}`}
          className={PHONE_TARGET}
          value={entryKind}
          onChange={(ev) => setEntryKind(ev.target.value as HrRecognitionDisciplineKind)}
          data-testid="hr-rd-kind"
        >
          {HR_RECOGNITION_DISCIPLINE_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`kinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {isDiscipline && (
        <div className="space-y-1">
          <Label htmlFor={`hr-rd-form-${formId}`}>{t('disciplineFormLabel')}</Label>
          <NativeSelect
            id={`hr-rd-form-${formId}`}
            className={PHONE_TARGET}
            value={disciplineForm}
            onChange={(ev) => setDisciplineForm(ev.target.value as HrDisciplineForm)}
            data-testid="hr-rd-discipline-form"
          >
            {HR_DISCIPLINE_FORMS.map((form) => (
              <NativeSelectOption key={form} value={form}>
                {t(`disciplineForms.${form}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      <div className="space-y-1 sm:col-span-2">
        <Label htmlFor={`hr-rd-title-${formId}`}>{t('titleLabel')}</Label>
        <Input
          id={`hr-rd-title-${formId}`}
          className={PHONE_TARGET}
          maxLength={HR_RECOG_DISC_TITLE_MAX}
          value={title}
          onChange={(ev) => setTitle(ev.target.value)}
          placeholder={t('titlePlaceholder')}
          data-testid="hr-rd-title"
        />
      </div>

      <div className="space-y-1">
        <Label htmlFor={`hr-rd-issued-${formId}`}>{t('issuedOnLabel')}</Label>
        <Input
          id={`hr-rd-issued-${formId}`}
          type="date"
          className={PHONE_TARGET}
          value={issuedOn}
          onChange={(ev) => setIssuedOn(ev.target.value)}
          data-testid="hr-rd-issued-on"
        />
      </div>

      {isDiscipline ? (
        <>
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-hearing-${formId}`}>{t('hearingHeldOnLabel')}</Label>
            <Input
              id={`hr-rd-hearing-${formId}`}
              type="date"
              className={PHONE_TARGET}
              value={hearingHeldOn}
              onChange={(ev) => setHearingHeldOn(ev.target.value)}
              data-testid="hr-rd-hearing-on"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-hearing-ref-${formId}`}>{t('hearingRefLabel')}</Label>
            <Input
              id={`hr-rd-hearing-ref-${formId}`}
              className={PHONE_TARGET}
              maxLength={HR_RECOG_DISC_HEARING_REF_MAX}
              value={hearingReference}
              onChange={(ev) => setHearingReference(ev.target.value)}
              placeholder={t('hearingRefPlaceholder')}
              data-testid="hr-rd-hearing-ref"
            />
          </div>
        </>
      ) : (
        <>
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-bonus-${formId}`}>{t('spotBonusLabel', { currency: orgCurrency })}</Label>
            <Input
              id={`hr-rd-bonus-${formId}`}
              className={PHONE_TARGET}
              inputMode="decimal"
              value={spotBonusAmount}
              aria-invalid={!spotBonusValid || undefined}
              onChange={(ev) => setSpotBonusAmount(sanitizeHrMoneyInput(ev.target.value))}
              placeholder={t('spotBonusPlaceholder')}
              data-testid="hr-rd-bonus-amount"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-month-${formId}`}>{t('adjustmentMonthLabel')}</Label>
            <Input
              id={`hr-rd-month-${formId}`}
              className={PHONE_TARGET}
              value={adjustmentMonth}
              onChange={(ev) => setAdjustmentMonth(ev.target.value)}
              placeholder="YYYY-MM"
              data-testid="hr-rd-adjustment-month"
            />
          </div>
          {hasBonus && (
            <div className="flex items-center gap-2 sm:col-span-2">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  id={`hr-rd-adj-check-${formId}`}
                  checked={createPayrollAdjustment}
                  onCheckedChange={(checked) => setCreatePayrollAdjustment(Boolean(checked))}
                  data-testid="hr-rd-create-adjustment"
                />
                <span>{t('createPayrollAdjustmentLabel')}</span>
              </label>
            </div>
          )}
        </>
      )}

      <div className="space-y-1 sm:col-span-2 lg:col-span-3">
        <Label htmlFor={`hr-rd-summary-${formId}`}>{t('summaryLabel')}</Label>
        <Textarea
          id={`hr-rd-summary-${formId}`}
          rows={2}
          maxLength={HR_RECOG_DISC_SUMMARY_MAX}
          value={summary}
          onChange={(ev) => setSummary(ev.target.value)}
          placeholder={t('summaryPlaceholder')}
          data-testid="hr-rd-summary"
        />
      </div>

      {isDiscipline && !hearingHeldOn && (
        <p className="text-xs text-warning sm:col-span-2 lg:col-span-3" data-testid="hr-rd-hearing-warning">
          {t('warnings.missing_hearing_date')}
        </p>
      )}
      {invalidHearingDate && (
        <p className="text-xs text-destructive sm:col-span-2 lg:col-span-3">
          {t('invalidHearingDate')}
        </p>
      )}
      {saveMut.error && (
        <div className="sm:col-span-2 lg:col-span-3">
          <ErrorText>{errorMessage(saveMut.error)}</ErrorText>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-3">
        <Button
          type="submit"
          size="sm"
          className={PHONE_TARGET}
          disabled={!canSubmit || saveMut.isPending}
          data-testid="hr-rd-submit"
        >
          {saveMut.isPending ? t('saving') : t('saveBtn')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          onClick={onCancel}
          data-testid="hr-rd-cancel"
        >
          {t('cancelBtn')}
        </Button>
      </div>
    </form>
  );
}

function LyRecognitionDisciplineHelper({
  employeeId,
  initialResult,
}: {
  employeeId: string;
  initialResult?: HrRecognitionDisciplineSummaryResult | null | undefined;
}) {
  const t = useTranslations('hrEmployees.recognitionDiscipline');
  const { locale } = useLocaleSetting();
  const [mode, setMode] = useState<HrRecognitionDisciplineAiMode>('discipline_checklist');
  const [disciplineForm, setDisciplineForm] = useState<HrDisciplineForm>('khien_trach');
  const [result, setResult] = useState<HrRecognitionDisciplineSummaryResult | null>(initialResult ?? null);

  const askMut = useMutation({
    mutationFn: () =>
      client.hr.recognitionDiscipline.summary({
        employeeId,
        mode,
        ...(mode === 'discipline_checklist' ? { disciplineForm } : {}),
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => setResult(res),
  });

  const activeResult = result ?? initialResult ?? null;

  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-3" data-testid="hr-rd-ly-panel">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={`hr-rd-ly-mode-${employeeId}`}>{t('lyModeLabel')}</Label>
          <NativeSelect
            id={`hr-rd-ly-mode-${employeeId}`}
            className={PHONE_TARGET}
            value={mode}
            onChange={(ev) => setMode(ev.target.value as HrRecognitionDisciplineAiMode)}
            data-testid="hr-rd-ly-mode"
          >
            {HR_RECOGNITION_DISCIPLINE_AI_MODES.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {t(`lyModes.${m}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {mode === 'discipline_checklist' && (
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-ly-form-${employeeId}`}>{t('disciplineFormLabel')}</Label>
            <NativeSelect
              id={`hr-rd-ly-form-${employeeId}`}
              className={PHONE_TARGET}
              value={disciplineForm}
              onChange={(ev) => setDisciplineForm(ev.target.value as HrDisciplineForm)}
              data-testid="hr-rd-ly-form"
            >
              {HR_DISCIPLINE_FORMS.map((f) => (
                <NativeSelectOption key={f} value={f}>
                  {t(`disciplineForms.${f}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          disabled={askMut.isPending}
          onClick={() => askMut.mutate()}
          data-testid="hr-rd-ly-ask"
        >
          {askMut.isPending ? t('lyLoading') : t('lyAskBtn')}
        </Button>
      </div>

      <p className="text-xs text-subtle-foreground">{t('lyPrivacyHint')}</p>

      {askMut.error && <ErrorText>{errorMessage(askMut.error)}</ErrorText>}

      {activeResult && (
        <div className="space-y-2 rounded border bg-background p-3" data-testid="hr-rd-ly-result">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={activeResult.status === 'used' ? 'proposal' : 'secondary'}>
              {activeResult.status === 'used' ? t('lyBadge') : t(`aiStates.${activeResult.status}`)}
            </Badge>
            {activeResult.expungedAfterOn && (
              <span className="text-xs text-subtle-foreground tabular-nums">
                {t('expungedAfterLabel', { date: activeResult.expungedAfterOn })}
              </span>
            )}
          </div>
          <p className="text-sm text-foreground">{activeResult.summary}</p>
          {activeResult.checklist.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
              {activeResult.checklist.map((line, idx) => (
                <li key={idx}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function RecognitionDisciplineRowActions({
  item,
  linkBonusTargetId,
  setLinkBonusTargetId,
  confirmRevokeId,
  setConfirmRevokeId,
  onChanged,
}: {
  item: HrRecognitionDisciplineView;
  linkBonusTargetId: string | null;
  setLinkBonusTargetId: (id: string | null) => void;
  confirmRevokeId: string | null;
  setConfirmRevokeId: (id: string | null) => void;
  onChanged: () => Promise<void> | void;
}) {
  const t = useTranslations('hrEmployees.recognitionDiscipline');
  const orgCurrency = useHrCurrency();
  const { locale } = useLocaleSetting();
  const [bonusAmt, setBonusAmt] = useState(() =>
    formatHrCanonicalForLocale(item.spotBonusAmount, locale, orgCurrency),
  );
  const parsedBonusAmt = normalizeHrCurrencyInput(bonusAmt, orgCurrency, locale, 2);
  const bonusAmtValid = parsedBonusAmt !== '' && !/^0+(?:\.0+)?$/.test(parsedBonusAmt);
  const bonusAmtInvalid = bonusAmt.trim() !== '' && !bonusAmtValid;
  const [bonusMonth, setBonusMonth] = useState(item.adjustmentMonth ?? currentMonthVn());
  const [revokeReason, setRevokeReason] = useState('');

  const expungeMut = useMutation({
    mutationFn: () => client.hr.recognitionDiscipline.expunge({ recordId: item.id }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onChanged();
    },
  });

  const linkBonusMut = useMutation({
    mutationFn: () =>
      client.hr.recognitionDiscipline.linkBonus({
        recordId: item.id,
        spotBonusAmount: parsedBonusAmt,
        adjustmentMonth: bonusMonth.trim(),
      }),
    onSuccess: async () => {
      setLinkBonusTargetId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onChanged();
    },
  });

  const revokeMut = useMutation({
    mutationFn: () =>
      client.hr.recognitionDiscipline.revoke({
        recordId: item.id,
        reason: revokeReason.trim() ? revokeReason.trim() : null,
      }),
    onSuccess: async () => {
      setConfirmRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await onChanged();
    },
  });

  if (item.status !== 'active') return null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {item.expungementEligible && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={expungeMut.isPending}
            onClick={() => expungeMut.mutate()}
            data-testid="hr-rd-expunge-btn"
          >
            {expungeMut.isPending ? t('saving') : t('expungeBtn')}
          </Button>
        )}

        {item.entryKind !== 'discipline' && item.payrollAdjustmentId === null && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() =>
              setLinkBonusTargetId(linkBonusTargetId === item.id ? null : item.id)
            }
            data-testid="hr-rd-link-bonus-btn"
          >
            {t('linkBonusBtn')}
          </Button>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          onClick={() =>
            setConfirmRevokeId(confirmRevokeId === item.id ? null : item.id)
          }
          data-testid="hr-rd-revoke-btn"
        >
          {t('revokeBtn')}
        </Button>
      </div>

      {linkBonusTargetId === item.id && (
        <div className="flex flex-wrap items-end gap-2 rounded border bg-muted/20 p-2" data-testid="hr-rd-link-bonus-box">
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-link-amt-${item.id}`}>{t('spotBonusLabel', { currency: orgCurrency })}</Label>
            <Input
              id={`hr-rd-link-amt-${item.id}`}
              className={`w-36 ${PHONE_TARGET}`}
              value={bonusAmt}
              aria-invalid={bonusAmtInvalid || undefined}
              onChange={(ev) => setBonusAmt(sanitizeHrMoneyInput(ev.target.value))}
              placeholder={orgCurrency === 'VND' ? '500000' : undefined}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-link-mon-${item.id}`}>{t('adjustmentMonthLabel')}</Label>
            <Input
              id={`hr-rd-link-mon-${item.id}`}
              className={`w-28 ${PHONE_TARGET}`}
              value={bonusMonth}
              onChange={(ev) => setBonusMonth(ev.target.value)}
              placeholder="YYYY-MM"
            />
          </div>
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            disabled={!bonusAmtValid || !/^\d{4}-(0[1-9]|1[0-2])$/.test(bonusMonth.trim()) || linkBonusMut.isPending}
            onClick={() => linkBonusMut.mutate()}
            data-testid="hr-rd-link-bonus-confirm"
          >
            {linkBonusMut.isPending ? t('saving') : t('confirmBonusBtn')}
          </Button>
        </div>
      )}

      {confirmRevokeId === item.id && (
        <div className="flex flex-wrap items-end gap-2 rounded border bg-muted/20 p-2" data-testid="hr-rd-revoke-confirm-box">
          <div className="space-y-1">
            <Label htmlFor={`hr-rd-rev-reason-${item.id}`}>{t('revokeReasonLabel')}</Label>
            <Input
              id={`hr-rd-rev-reason-${item.id}`}
              className={PHONE_TARGET}
              maxLength={HR_RECOG_DISC_REVOKE_REASON_MAX}
              value={revokeReason}
              onChange={(ev) => setRevokeReason(ev.target.value)}
              placeholder={t('revokeReasonPlaceholder')}
            />
          </div>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className={PHONE_TARGET}
            disabled={revokeMut.isPending}
            onClick={() => revokeMut.mutate()}
            data-testid="hr-rd-revoke-confirm"
          >
            {t('revokeConfirmBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setConfirmRevokeId(null)}
            data-testid="hr-rd-revoke-cancel"
          >
            {t('cancelBtn')}
          </Button>
        </div>
      )}

      {expungeMut.error && <ErrorText>{errorMessage(expungeMut.error)}</ErrorText>}
      {linkBonusMut.error && <ErrorText>{errorMessage(linkBonusMut.error)}</ErrorText>}
      {revokeMut.error && <ErrorText>{errorMessage(revokeMut.error)}</ErrorText>}
    </div>
  );
}

export function HrRecognitionDisciplineWorkspace({
  employees,
  entities,
  initialConfirmRevokeId = null,
}: {
  employees: readonly HrEmployeeSummary[];
  entities: readonly LegalEntity[] | undefined;
  initialConfirmRevokeId?: string | null | undefined;
}) {
  const t = useTranslations('hrEmployees.recognitionDiscipline');
  const f = useFormat();
  const [filter, setFilter] = useState<LedgerFilter>('all');
  const [entityId, setEntityId] = useState<string>('');
  const [showAdd, setShowAdd] = useState(false);
  const [linkBonusTargetId, setLinkBonusTargetId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(initialConfirmRevokeId);

  const queryInput = {
    ...(entityId ? { legalEntityId: entityId } : {}),
    ...(filter === 'recognition' || filter === 'kudos' || filter === 'discipline'
      ? { entryKind: filter }
      : {}),
    ...(filter === 'expungementDueSoon' ? { expungementDueSoon: true } : {}),
    status: 'all' as const,
  };

  const listQ = useQuery({
    ...orpc.hr.recognitionDiscipline.list.queryOptions({ input: queryInput }),
    ...ONCE,
  });

  const activeEmployees = employees.filter((e) => e.status === 'active');
  const data: HrRecognitionDisciplineListResult | undefined = listQ.data;
  const counts = data?.counts ?? {
    total: 0,
    active: 0,
    recognition: 0,
    kudos: 0,
    discipline: 0,
    expungementDueSoon: 0,
    expunged: 0,
    revoked: 0,
  };

  return (
    <Card className="mt-6 space-y-4 p-4" data-testid="hr-rd-workspace">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {activeEmployees.length > 0 && (
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setShowAdd((v) => !v)}
            data-testid="hr-rd-add-btn"
          >
            {showAdd ? t('closeFormBtn') : t('addBtn')}
          </Button>
        )}
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded border bg-muted/20 p-2.5">
          <p className="text-xs text-subtle-foreground">{t('kpiRecognition')}</p>
          <p className="text-lg font-semibold tabular-nums">{f.number(counts.recognition)}</p>
        </div>
        <div className="rounded border bg-muted/20 p-2.5">
          <p className="text-xs text-subtle-foreground">{t('kpiKudos')}</p>
          <p className="text-lg font-semibold tabular-nums">{f.number(counts.kudos)}</p>
        </div>
        <div className="rounded border bg-muted/20 p-2.5">
          <p className="text-xs text-subtle-foreground">{t('kpiDiscipline')}</p>
          <p className="text-lg font-semibold tabular-nums">{f.number(counts.discipline)}</p>
        </div>
        <div className="rounded border bg-muted/20 p-2.5">
          <p className="text-xs text-subtle-foreground">{t('kpiExpungeDue')}</p>
          <p className="text-lg font-semibold tabular-nums">{f.number(counts.expungementDueSoon)}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {(
          ['all', 'recognition', 'kudos', 'discipline', 'expungementDueSoon'] as const
        ).map((key) => (
          <Button
            key={key}
            type="button"
            variant={filter === key ? 'default' : 'outline'}
            size="sm"
            aria-pressed={filter === key}
            className={PHONE_TARGET}
            onClick={() => setFilter(key)}
            data-testid={`hr-rd-filter-${key}`}
          >
            {t(`filters.${key}`)}
          </Button>
        ))}

        {entities && entities.length > 1 && (
          <div className="ml-auto flex items-center gap-2">
            <Label htmlFor="hr-rd-entity-filter">{t('entityLabel')}</Label>
            <NativeSelect
              id="hr-rd-entity-filter"
              className={PHONE_TARGET}
              value={entityId}
              onChange={(ev) => setEntityId(ev.target.value)}
              data-testid="hr-rd-entity-filter"
            >
              <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {showAdd && activeEmployees.length > 0 && (
        <RecognitionDisciplineForm
          employeeOptions={activeEmployees}
          onDone={async () => {
            setShowAdd(false);
            await listQ.refetch();
          }}
          onCancel={() => setShowAdd(false)}
        />
      )}

      {listQ.isPending ? (
        <TableSkeleton columns={5} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : !data || data.items.length === 0 ? (
        <p className="text-xs text-subtle-foreground" data-testid="hr-rd-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-2" data-testid="hr-rd-list">
          {data.items.map((item) => {
            const expungeLabel = item.expungedAt
              ? t('expungedOnDate', { date: item.expungedAt.slice(0, 10) })
              : item.expungedAfterOn
                ? t('expungedAfterLabel', { date: item.expungedAfterOn })
                : null;
            const dueSoonLabel =
              item.daysUntilExpungement !== null && item.daysUntilExpungement > 0
                ? t('expungeDueInDays', { days: String(item.daysUntilExpungement) })
                : null;

            return (
              <div
                key={item.id}
                className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-start sm:justify-between"
                data-testid="hr-rd-row"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={KIND_BADGE_VARIANT[item.entryKind]}>
                      {t(`kinds.${item.entryKind}`)}
                    </Badge>
                    {item.disciplineForm && (
                      <Badge variant="outline">
                        {t(`disciplineForms.${item.disciplineForm}`)}
                      </Badge>
                    )}
                    <Badge variant={STATUS_BADGE_VARIANT[item.status]}>
                      {t(`statuses.${item.status}`)}
                    </Badge>
                    <span className="text-sm font-medium text-foreground">{item.employeeName}</span>
                    {item.departmentName && (
                      <span className="text-xs text-subtle-foreground">({item.departmentName})</span>
                    )}
                  </div>
                  <p className="text-sm font-medium text-foreground">{item.title}</p>
                  {item.summary && <p className="text-xs text-subtle-foreground">{item.summary}</p>}
                  <div className="flex flex-wrap items-center gap-3 text-xs text-subtle-foreground">
                    <span className="tabular-nums">{t('issuedInline', { date: item.issuedOn })}</span>
                    {item.hearingHeldOn && (
                      <span className="tabular-nums">
                        {t('hearingInline', { date: item.hearingHeldOn })}
                      </span>
                    )}
                    {item.spotBonusAmount && (
                      <span className="font-medium text-foreground tabular-nums">
                        {t('spotBonusInline', { amount: f.money(item.spotBonusAmount) })}
                        {item.adjustmentStatus
                          ? ` (${t(`adjustmentStatuses.${item.adjustmentStatus}`)})`
                          : ''}
                      </span>
                    )}
                  </div>
                  {item.proceduralWarnings.length > 0 && item.status === 'active' && (
                    <div className="flex flex-wrap gap-2" data-testid="hr-rd-warnings">
                      {item.proceduralWarnings.map((w) => (
                        <span key={w} className="text-xs text-warning">
                          {t(`warnings.${w}`)}
                        </span>
                      ))}
                    </div>
                  )}
                  <ExpungementMeta
                    item={item}
                    expungeLabel={expungeLabel}
                    dueSoonLabel={dueSoonLabel}
                    readyLabel={t('expungeReadyBadge')}
                  />
                </div>
                <RecognitionDisciplineRowActions
                  item={item}
                  linkBonusTargetId={linkBonusTargetId}
                  setLinkBonusTargetId={setLinkBonusTargetId}
                  confirmRevokeId={confirmRevokeId}
                  setConfirmRevokeId={setConfirmRevokeId}
                  onChanged={async () => {
                    await listQ.refetch();
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function HrEmployeeRecognitionDisciplinePanel({
  employeeId,
  active,
  initialSummaryResult,
}: {
  employeeId: string;
  active: boolean;
  initialSummaryResult?: HrRecognitionDisciplineSummaryResult | null | undefined;
}) {
  const t = useTranslations('hrEmployees.recognitionDiscipline');
  const f = useFormat();
  const [showAdd, setShowAdd] = useState(false);
  const [linkBonusTargetId, setLinkBonusTargetId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);

  const listQ = useQuery({
    ...orpc.hr.recognitionDiscipline.list.queryOptions({
      input: { employeeId, status: 'all' },
    }),
    ...ONCE,
  });

  const data = listQ.data;

  return (
    <div className="mt-3 space-y-3 rounded-md border p-3" data-testid="hr-employee-rd-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('panelTitle')}</h3>
          <p className="text-xs text-subtle-foreground">{t('panelSubtitle')}</p>
        </div>
        {active && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setShowAdd((v) => !v)}
            data-testid="hr-emp-rd-add-btn"
          >
            {showAdd ? t('closeFormBtn') : t('addBtn')}
          </Button>
        )}
      </div>

      {showAdd && active && (
        <RecognitionDisciplineForm
          fixedEmployeeId={employeeId}
          onDone={async () => {
            setShowAdd(false);
            await listQ.refetch();
          }}
          onCancel={() => setShowAdd(false)}
        />
      )}

      <LyRecognitionDisciplineHelper employeeId={employeeId} initialResult={initialSummaryResult} />

      {listQ.isPending ? (
        <TableSkeleton columns={4} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : !data || data.items.length === 0 ? (
        <p className="text-xs text-subtle-foreground">{t('emptyEmployee')}</p>
      ) : (
        <div className="space-y-2">
          {data.items.map((item) => {
            const expungeLabel = item.expungedAt
              ? t('expungedOnDate', { date: item.expungedAt.slice(0, 10) })
              : item.expungedAfterOn
                ? t('expungedAfterLabel', { date: item.expungedAfterOn })
                : null;
            const dueSoonLabel =
              item.daysUntilExpungement !== null && item.daysUntilExpungement > 0
                ? t('expungeDueInDays', { days: String(item.daysUntilExpungement) })
                : null;
            return (
              <div key={item.id} className="space-y-2 rounded border p-2.5" data-testid="hr-emp-rd-row">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={KIND_BADGE_VARIANT[item.entryKind]}>
                    {t(`kinds.${item.entryKind}`)}
                  </Badge>
                  {item.disciplineForm && (
                    <Badge variant="outline">
                      {t(`disciplineForms.${item.disciplineForm}`)}
                    </Badge>
                  )}
                  <Badge variant={STATUS_BADGE_VARIANT[item.status]}>
                    {t(`statuses.${item.status}`)}
                  </Badge>
                  <span className="text-xs text-subtle-foreground tabular-nums">
                    {t('issuedInline', { date: item.issuedOn })}
                  </span>
                </div>
                <p className="text-sm font-medium text-foreground">{item.title}</p>
                {item.summary && <p className="text-xs text-subtle-foreground">{item.summary}</p>}
                {item.spotBonusAmount && (
                  <p className="text-xs font-medium text-foreground tabular-nums">
                    {t('spotBonusInline', { amount: f.money(item.spotBonusAmount) })}
                  </p>
                )}
                <ExpungementMeta
                  item={item}
                  expungeLabel={expungeLabel}
                  dueSoonLabel={dueSoonLabel}
                  readyLabel={t('expungeReadyBadge')}
                />
                <RecognitionDisciplineRowActions
                  item={item}
                  linkBonusTargetId={linkBonusTargetId}
                  setLinkBonusTargetId={setLinkBonusTargetId}
                  confirmRevokeId={confirmRevokeId}
                  setConfirmRevokeId={setConfirmRevokeId}
                  onChanged={async () => {
                    await listQ.refetch();
                  }}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function HrSelfRecognitionDisciplineCard() {
  const t = useTranslations('hrMy.recognitionDiscipline');
  const f = useFormat();
  const [targetEmpId, setTargetEmpId] = useState('');
  const [kudosTitle, setKudosTitle] = useState('');
  const [kudosSummary, setKudosSummary] = useState('');
  const [showForm, setShowForm] = useState(false);

  const feedQ = useQuery({
    ...orpc.hr.self.recognitionDiscipline.list.queryOptions({ input: {} }),
    ...ONCE,
  });

  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.recognitionDiscipline.submitKudos({
        employeeId: targetEmpId || (feedQ.data?.peerOptions[0]?.id ?? ''),
        title: kudosTitle.trim(),
        summary: kudosSummary.trim() ? kudosSummary.trim() : null,
      }),
    onSuccess: async () => {
      setKudosTitle('');
      setKudosSummary('');
      setShowForm(false);
      await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
      await feedQ.refetch();
    },
  });

  const data: HrSelfRecognitionDisciplineResult | undefined = feedQ.data;
  const peers = data?.peerOptions ?? [];
  const selectedPeer = targetEmpId || peers[0]?.id || '';

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!selectedPeer || !kudosTitle.trim() || submitMut.isPending) return;
    submitMut.mutate();
  };

  return (
    <Card className="space-y-4 p-4" data-testid="hr-my-recognition-discipline">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {peers.length > 0 && (
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => setShowForm((v) => !v)}
            data-testid="hr-my-kudos-toggle"
          >
            {showForm ? t('closeKudosBtn') : t('sendKudosBtn')}
          </Button>
        )}
      </div>

      {showForm && peers.length > 0 && (
        <form
          className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2"
          onSubmit={handleSubmit}
          data-testid="hr-my-kudos-form"
        >
          <div className="space-y-1">
            <Label htmlFor="hr-my-kudos-peer">{t('peerLabel')}</Label>
            <NativeSelect
              id="hr-my-kudos-peer"
              className={PHONE_TARGET}
              value={selectedPeer}
              onChange={(ev) => setTargetEmpId(ev.target.value)}
              data-testid="hr-my-kudos-peer"
            >
              {peers.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.departmentName ? `${p.displayName} (${p.departmentName})` : p.displayName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-my-kudos-title">{t('kudosTitleLabel')}</Label>
            <Input
              id="hr-my-kudos-title"
              className={PHONE_TARGET}
              maxLength={HR_RECOG_DISC_TITLE_MAX}
              value={kudosTitle}
              onChange={(ev) => setKudosTitle(ev.target.value)}
              placeholder={t('kudosTitlePlaceholder')}
              data-testid="hr-my-kudos-title"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="hr-my-kudos-summary">{t('kudosSummaryLabel')}</Label>
            <Textarea
              id="hr-my-kudos-summary"
              rows={2}
              maxLength={HR_RECOG_DISC_SUMMARY_MAX}
              value={kudosSummary}
              onChange={(ev) => setKudosSummary(ev.target.value)}
              placeholder={t('kudosSummaryPlaceholder')}
              data-testid="hr-my-kudos-summary"
            />
          </div>
          {submitMut.error && (
            <div className="sm:col-span-2">
              <ErrorText>{errorMessage(submitMut.error)}</ErrorText>
            </div>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={!selectedPeer || !kudosTitle.trim() || submitMut.isPending}
              data-testid="hr-my-kudos-submit"
            >
              {submitMut.isPending ? t('sending') : t('submitKudosBtn')}
            </Button>
          </div>
        </form>
      )}

      {feedQ.isPending ? (
        <TableSkeleton columns={3} />
      ) : feedQ.error ? (
        <ErrorText>{errorMessage(feedQ.error)}</ErrorText>
      ) : !data ? null : (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">{t('myRecordsHeading')}</h3>
            {data.myRecords.length === 0 ? (
              <p className="text-xs text-subtle-foreground">{t('myRecordsEmpty')}</p>
            ) : (
              data.myRecords.map((rec) => (
                <div key={rec.id} className="space-y-1 rounded border p-2.5" data-testid="hr-my-rd-record">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={KIND_BADGE_VARIANT[rec.entryKind]}>
                      {t(`kinds.${rec.entryKind}`)}
                    </Badge>
                    {rec.disciplineForm && (
                      <Badge variant="outline">{t(`disciplineForms.${rec.disciplineForm}`)}</Badge>
                    )}
                    <Badge variant={STATUS_BADGE_VARIANT[rec.status]}>
                      {t(`statuses.${rec.status}`)}
                    </Badge>
                  </div>
                  <p className="text-sm font-medium text-foreground">{rec.title}</p>
                  {rec.summary && <p className="text-xs text-subtle-foreground">{rec.summary}</p>}
                  <div className="flex flex-wrap gap-3 text-xs text-subtle-foreground tabular-nums">
                    <span>{t('issuedInline', { date: rec.issuedOn })}</span>
                    {rec.expungedAfterOn && rec.status === 'active' && (
                      <span>{t('expungedAfterInline', { date: rec.expungedAfterOn })}</span>
                    )}
                    {rec.spotBonusAmount && (
                      <span className="font-medium text-foreground">
                        {t('spotBonusInline', { amount: f.money(rec.spotBonusAmount) })}
                      </span>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">{t('kudosFeedHeading')}</h3>
            {data.kudosFeed.length === 0 ? (
              <p className="text-xs text-subtle-foreground">{t('kudosFeedEmpty')}</p>
            ) : (
              data.kudosFeed.map((k) => (
                <div key={k.id} className="space-y-1 rounded border bg-muted/20 p-2.5" data-testid="hr-my-kudos-item">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="text-sm font-medium text-foreground">{k.employeeName}</span>
                    <span className="text-xs text-subtle-foreground tabular-nums">{k.issuedOn}</span>
                  </div>
                  <p className="text-sm text-foreground">{k.title}</p>
                  {k.summary && <p className="text-xs text-subtle-foreground">{k.summary}</p>}
                  {k.recordedByName && (
                    <p className="text-xs text-subtle-foreground">
                      {t('fromPeerInline', { name: k.recordedByName })}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
