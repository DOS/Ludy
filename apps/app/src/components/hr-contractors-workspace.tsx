// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-1, #7406): CTV/freelancer/seasonal contractor directory, SubjectVault MFA-gated PII reveal,
// 08/CK-TNCN tax exemption commitment tracking, and 10-year VN retention PDPL erasure.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CONTRACTOR_RESIDENCY_STATUSES,
  isGlobalPack,
  vietnamToday,
  type HrContractorAiCheckResult,
  type HrContractorDetail,
  type HrContractorPayoutSummary,
  type HrContractorPostingResult,
  type HrContractorResidencyStatus,
  type HrContractorSummary,
  type HrContractorVietQrResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { bankByCode } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { BankSelect } from './bank-select.tsx';
import { HrContractorAiPanel } from './hr-contractor-ai-panel.tsx';
import { HrContractorPayoutsPanel } from './hr-contractor-payouts-panel.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { DataTable, Empty, ErrorText, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

type StatusFilter = 'active' | 'ended' | 'all';

interface ContractorFormState {
  legalEntityId: string;
  displayName: string;
  residencyStatus: HrContractorResidencyStatus;
  serviceCategory: string;
  email: string;
  phone: string;
  bankCode: string;
  nationalId: string;
  taxCode: string;
  bankAccount: string;
  notes: string;
}

const emptyForm = (defaultEntityId = ''): ContractorFormState => ({
  legalEntityId: defaultEntityId,
  displayName: '',
  residencyStatus: 'resident',
  serviceCategory: '',
  email: '',
  phone: '',
  bankCode: '',
  nationalId: '',
  taxCode: '',
  bankAccount: '',
  notes: '',
});

const isValidOptionalTaxCode = (v: string) => v.trim() === '' || /^(\d{10}|\d{12})$/.test(v.trim());
const isValidOptionalNationalId = (v: string) =>
  v.trim() === '' || /^[A-Za-z0-9][A-Za-z0-9 .-]{5,29}$/.test(v.trim());
const isValidOptionalBankAccount = (v: string) =>
  v.trim() === '' || /^[A-Za-z0-9][A-Za-z0-9 .-]{5,33}$/.test(v.trim());

function ContractorFormPanel({
  editing,
  entities,
  defaultEntityId,
  onSaved,
  onCancel,
}: {
  editing: HrContractorSummary | null;
  entities: readonly LegalEntity[];
  defaultEntityId: string;
  onSaved: (contractorId: string) => Promise<void>;
  onCancel: () => void;
}) {
  const t = useTranslations('hrPayroll.contractors');
  const [form, setForm] = useState<ContractorFormState>(() =>
    editing
      ? {
          legalEntityId: editing.legalEntityId,
          displayName: editing.displayName,
          residencyStatus: editing.residencyStatus,
          serviceCategory: editing.serviceCategory ?? '',
          email: editing.email ?? '',
          phone: editing.phone ?? '',
          bankCode: editing.bankCode ?? '',
          nationalId: '',
          taxCode: '',
          bankAccount: '',
          notes: editing.notes ?? '',
        }
      : emptyForm(defaultEntityId),
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const saveM = useMutation({
    mutationFn: async () => {
      const displayName = form.displayName.trim();
      if (!displayName) {
        throw new Error(t('invalidInput'));
      }
      if (
        !isValidOptionalTaxCode(form.taxCode) ||
        !isValidOptionalNationalId(form.nationalId) ||
        !isValidOptionalBankAccount(form.bankAccount)
      ) {
        throw new Error(t('invalidInput'));
      }
      if (editing) {
        const res = await client.hr.contractors.update({
          contractorId: editing.id,
          ...(editing.status === 'active'
            ? {
                displayName,
                residencyStatus: form.residencyStatus,
                serviceCategory: form.serviceCategory.trim() || null,
                email: form.email.trim() || null,
                phone: form.phone.trim() || null,
                notes: form.notes.trim() || null,
                bankCode: form.bankCode || null,
                ...(form.nationalId.trim() !== '' ? { nationalId: form.nationalId.trim() } : {}),
              }
            : form.bankCode !== ''
              ? { bankCode: form.bankCode }
              : {}),
          ...(form.taxCode.trim() !== '' ? { taxCode: form.taxCode.trim() } : {}),
          ...(form.bankAccount.trim() !== '' ? { bankAccount: form.bankAccount.trim() } : {}),
        });
        return res.contractorId;
      }
      const res = await client.hr.contractors.create({
        ...(form.legalEntityId ? { legalEntityId: form.legalEntityId } : {}),
        displayName,
        residencyStatus: form.residencyStatus,
        ...(form.serviceCategory.trim() !== '' ? { serviceCategory: form.serviceCategory.trim() } : {}),
        ...(form.email.trim() !== '' ? { email: form.email.trim() } : {}),
        ...(form.phone.trim() !== '' ? { phone: form.phone.trim() } : {}),
        ...(form.bankCode !== '' ? { bankCode: form.bankCode } : {}),
        ...(form.nationalId.trim() !== '' ? { nationalId: form.nationalId.trim() } : {}),
        ...(form.taxCode.trim() !== '' ? { taxCode: form.taxCode.trim() } : {}),
        ...(form.bankAccount.trim() !== '' ? { bankAccount: form.bankAccount.trim() } : {}),
        ...(form.notes.trim() !== '' ? { notes: form.notes.trim() } : {}),
      });
      return res.contractorId;
    },
    onSuccess: async (contractorId) => {
      setValidationError(null);
      await onSaved(contractorId);
    },
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const displayName = form.displayName.trim();
    if (
      !displayName ||
      !isValidOptionalTaxCode(form.taxCode) ||
      !isValidOptionalNationalId(form.nationalId) ||
      !isValidOptionalBankAccount(form.bankAccount)
    ) {
      setValidationError(t('invalidInput'));
      return;
    }
    setValidationError(null);
    saveM.mutate();
  };

  return (
    <Card className="mb-6 block p-4" data-testid="hr-contractor-form">
      <h3 className="text-sm font-semibold text-foreground">{editing ? t('editButton') : t('addButton')}</h3>
      <form className="mt-4 grid gap-4 sm:grid-cols-2" onSubmit={handleSubmit}>
        {!editing && entities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="hr-contractor-entity">{t('legalEntity')}</Label>
            <NativeSelect
              id="hr-contractor-entity"
              className={PHONE_SELECT_TARGET}
              value={form.legalEntityId}
              onChange={(e) => setForm((s) => ({ ...s, legalEntityId: e.target.value }))}
            >
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-name">{t('displayName')}</Label>
          <Input
            id="hr-contractor-name"
            className={PHONE_INPUT_TARGET}
            value={form.displayName}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, displayName: e.target.value }))}
            data-testid="hr-contractor-name-input"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-residency">{t('residencyStatus')}</Label>
          <NativeSelect
            id="hr-contractor-residency"
            className={PHONE_SELECT_TARGET}
            value={form.residencyStatus}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) =>
              setForm((s) => ({ ...s, residencyStatus: e.target.value as HrContractorResidencyStatus }))
            }
            data-testid="hr-contractor-residency-select"
          >
            {HR_CONTRACTOR_RESIDENCY_STATUSES.map((r) => (
              <NativeSelectOption key={r} value={r}>
                {r === 'resident' ? t('residencyResident') : t('residencyNonResident')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-service">{t('serviceCategory')}</Label>
          <Input
            id="hr-contractor-service"
            className={PHONE_INPUT_TARGET}
            value={form.serviceCategory}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, serviceCategory: e.target.value }))}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-email">{t('email')}</Label>
          <Input
            id="hr-contractor-email"
            type="email"
            className={PHONE_INPUT_TARGET}
            value={form.email}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, email: e.target.value }))}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-phone">{t('phone')}</Label>
          <Input
            id="hr-contractor-phone"
            className={PHONE_INPUT_TARGET}
            value={form.phone}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, phone: e.target.value }))}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-national-id">{t('nationalId')}</Label>
          <Input
            id="hr-contractor-national-id"
            className={PHONE_INPUT_TARGET}
            value={form.nationalId}
            placeholder={editing?.hasNationalId ? t('maskedPresent') : undefined}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, nationalId: e.target.value }))}
            data-testid="hr-contractor-national-id-input"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-tax-code">{t('taxCode')}</Label>
          <Input
            id="hr-contractor-tax-code"
            className={PHONE_INPUT_TARGET}
            value={form.taxCode}
            placeholder={editing?.hasTaxCode ? t('maskedPresent') : undefined}
            onChange={(e) => setForm((s) => ({ ...s, taxCode: e.target.value }))}
            data-testid="hr-contractor-tax-code-input"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-bank">{t('bankCode')}</Label>
          <BankSelect
            id="hr-contractor-bank"
            value={form.bankCode}
            onChange={(bankCode) => setForm((s) => ({ ...s, bankCode }))}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-contractor-bank-account">{t('bankAccount')}</Label>
          <Input
            id="hr-contractor-bank-account"
            className={PHONE_INPUT_TARGET}
            value={form.bankAccount}
            placeholder={editing?.hasBankAccount ? t('maskedPresent') : undefined}
            onChange={(e) => setForm((s) => ({ ...s, bankAccount: e.target.value }))}
            data-testid="hr-contractor-bank-account-input"
          />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="hr-contractor-notes">{t('notes')}</Label>
          <Input
            id="hr-contractor-notes"
            className={PHONE_INPUT_TARGET}
            value={form.notes}
            disabled={editing !== null && editing.status !== 'active'}
            onChange={(e) => setForm((s) => ({ ...s, notes: e.target.value }))}
          />
        </div>
        {validationError && (
          <div className="sm:col-span-2">
            <ErrorText>{validationError}</ErrorText>
          </div>
        )}
        {saveM.error && (
          <div className="sm:col-span-2">
            <ErrorText>{errorMessage(saveM.error)}</ErrorText>
          </div>
        )}
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <Button type="submit" className={PHONE_TARGET} loading={saveM.isPending} data-testid="hr-contractor-save">
            {saveM.isPending ? t('saving') : t('saveButton')}
          </Button>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onCancel}>
            {t('cancelButton')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function ContractorDetailPanel({
  summary,
  isOwner,
  initialDetail,
  onMutated,
  onEdit,
  onClose,
}: {
  summary: HrContractorSummary;
  isOwner: boolean;
  initialDetail?: HrContractorDetail | null | undefined;
  onMutated: (notice: string) => Promise<void>;
  onEdit: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('hrPayroll.contractors');
  const f = useFormat();

  const [detail, setDetail] = useState<HrContractorDetail | null>(initialDetail ?? null);
  const [commitmentYear, setCommitmentYear] = useState(() => vietnamToday().slice(0, 4));
  const [signedOn, setSignedOn] = useState(() => vietnamToday());
  const [belowThreshold, setBelowThreshold] = useState(true);
  const [commitmentNotes, setCommitmentNotes] = useState('');
  const [endedOn, setEndedOn] = useState(() => vietnamToday());
  const [confirmErase, setConfirmErase] = useState(false);

  useEffect(() => {
    setDetail(initialDetail ?? null);
    setConfirmErase(false);
  }, [summary.id, initialDetail]);

  const revealM = useMutation({
    mutationFn: () => client.hr.contractors.detail({ contractorId: summary.id }),
    onSuccess: (res) => setDetail(res),
  });

  const saveCommitmentM = useMutation({
    mutationFn: () =>
      client.hr.contractors.commitmentSave({
        contractorId: summary.id,
        taxYear: Number(commitmentYear),
        signedOn,
        estimatedAnnualIncomeBelowThreshold: belowThreshold,
        notes: commitmentNotes.trim() || null,
      }),
    onSuccess: async () => {
      setCommitmentNotes('');
      await onMutated(t('commitmentSavedNotice'));
      if (detail) revealM.mutate();
    },
  });

  const revokeCommitmentM = useMutation({
    mutationFn: (commitmentId: string) => client.hr.contractors.commitmentRevoke({ commitmentId }),
    onSuccess: async () => {
      await onMutated(t('commitmentRevokedNotice'));
      if (detail) revealM.mutate();
    },
  });

  const endM = useMutation({
    mutationFn: () => client.hr.contractors.end({ contractorId: summary.id, endedOn }),
    onSuccess: async () => {
      await onMutated(t('endedNotice'));
    },
  });

  const eraseM = useMutation({
    mutationFn: () => client.hr.contractors.erase({ contractorId: summary.id }),
    onSuccess: async () => {
      setConfirmErase(false);
      setDetail(null);
      await onMutated(t('erasedNotice'));
    },
  });

  const bank = summary.bankCode ? bankByCode(summary.bankCode) : undefined;
  const active = summary.status === 'active' && !summary.erased;
  const canCreateCommitment = active && summary.residencyStatus === 'resident' && summary.hasTaxCode;

  return (
    <Card className="mb-6 block p-4" data-testid="hr-contractor-detail">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-foreground">{summary.displayName}</h3>
            <Badge variant={summary.residencyStatus === 'resident' ? 'secondary' : 'outline'}>
              {summary.residencyStatus === 'resident' ? t('residencyShortResident') : t('residencyShortNonResident')}
            </Badge>
            <Badge variant={summary.erased ? 'destructive' : summary.status === 'active' ? 'brand' : 'secondary'}>
              {summary.erased
                ? t('erasedBadge')
                : summary.status === 'active'
                  ? t('statusActive')
                  : t('statusEnded')}
            </Badge>
          </div>
          {summary.serviceCategory && <p className="mt-1 text-sm text-muted-foreground">{summary.serviceCategory}</p>}
          {summary.endedOn && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('endedOnLabel', { date: f.date(summary.endedOn) })}
              {summary.retentionUntil ? ` · ${t('retentionUntilLabel', { date: f.date(summary.retentionUntil) })}` : ''}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {!summary.erased && (
            <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} onClick={onEdit}>
              {t('editButton')}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={onClose}>
            {t('cancelButton')}
          </Button>
        </div>
      </div>

      {!summary.erased && (
        <div className="mt-4 rounded-lg border border-border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-medium text-foreground">{t('detailTitle')}</div>
            {!detail ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={revealM.isPending}
                onClick={() => revealM.mutate()}
                data-testid="hr-contractor-reveal"
              >
                {t('revealSensitive')}
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => setDetail(null)}
                data-testid="hr-contractor-hide"
              >
                {t('hideSensitive')}
              </Button>
            )}
          </div>

          {revealM.error &&
            (isStepUpRequired(revealM.error) ? (
              <div className="mt-3" data-testid="hr-contractor-stepup">
                <StepUpPrompt
                  action={t('stepUpPrompt')}
                  onVerified={() => revealM.mutate()}
                  onCancel={() => revealM.reset()}
                />
              </div>
            ) : (
              <div className="mt-3">
                <ErrorText>{errorMessage(revealM.error)}</ErrorText>
              </div>
            ))}

          <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-muted-foreground">{t('nationalIdLabel')}</dt>
              <dd className="font-mono text-foreground" data-testid="hr-contractor-national-id-value">
                {detail ? (detail.nationalId ?? t('missingField')) : summary.hasNationalId ? t('maskedPresent') : t('missingField')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('taxCodeLabel')}</dt>
              <dd className="font-mono text-foreground" data-testid="hr-contractor-tax-code-value">
                {detail ? (detail.taxCode ?? t('missingField')) : summary.hasTaxCode ? t('maskedPresent') : t('missingField')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('bankAccountLabel')}</dt>
              <dd className="font-mono text-foreground" data-testid="hr-contractor-bank-account-value">
                {detail
                  ? detail.bankAccount
                    ? `${bank ? `${bank.shortName} - ` : ''}${detail.bankAccount}`
                    : t('missingField')
                  : summary.hasBankAccount
                    ? `${bank ? `${bank.shortName} · ` : ''}${summary.bankAccountMasked ?? '****'}`
                    : t('missingField')}
              </dd>
            </div>
          </dl>
        </div>
      )}

      {!summary.erased && (
        <div className="mt-5 border-t border-border pt-4" data-testid="hr-contractor-commitments">
          <div className="flex items-center gap-1.5">
            <h4 className="text-sm font-semibold text-foreground">{t('commitmentSection')}</h4>
            <InfoPopover label={t('commitmentSection')} side="bottom" align="start">
              {t('commitmentHint')}
            </InfoPopover>
          </div>

          {!canCreateCommitment && active && (
            <p className="mt-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-warning" data-testid="hr-contractor-commitment-prereq">
              {summary.residencyStatus !== 'resident'
                ? t('commitmentRequiresResident')
                : t('commitmentRequiresTaxCode')}
            </p>
          )}

          {canCreateCommitment && (
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="hr-ck-year">{t('commitmentTaxYear')}</Label>
                <Input
                  id="hr-ck-year"
                  type="number"
                  min={2020}
                  max={2100}
                  className={PHONE_INPUT_TARGET}
                  value={commitmentYear}
                  onChange={(e) => setCommitmentYear(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-ck-signed">{t('commitmentSignedOn')}</Label>
                <Input
                  id="hr-ck-signed"
                  type="date"
                  className={PHONE_INPUT_TARGET}
                  value={signedOn}
                  onChange={(e) => setSignedOn(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-ck-notes">{t('commitmentNotes')}</Label>
                <Input
                  id="hr-ck-notes"
                  className={PHONE_INPUT_TARGET}
                  value={commitmentNotes}
                  onChange={(e) => setCommitmentNotes(e.target.value)}
                />
              </div>
              <Label
                htmlFor="hr-ck-below-threshold"
                className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-normal text-foreground sm:col-span-2"
              >
                <Checkbox
                  id="hr-ck-below-threshold"
                  checked={belowThreshold}
                  onCheckedChange={(checked) => setBelowThreshold(Boolean(checked))}
                />
                {t('commitmentBelowThreshold')}
              </Label>
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={saveCommitmentM.isPending}
                  disabled={
                    !/^\d{4}$/.test(commitmentYear) ||
                    Number(commitmentYear) < 2020 ||
                    Number(commitmentYear) > 2100 ||
                    !signedOn
                  }
                  onClick={() => saveCommitmentM.mutate()}
                  data-testid="hr-contractor-commitment-save"
                >
                  {t('commitmentSave')}
                </Button>
              </div>
            </div>
          )}

          {saveCommitmentM.error && <ErrorText>{errorMessage(saveCommitmentM.error)}</ErrorText>}
          {revokeCommitmentM.error && <ErrorText>{errorMessage(revokeCommitmentM.error)}</ErrorText>}

          {detail && (
            <div className="mt-3 space-y-2">
              {detail.commitments.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('commitmentEmpty')}</p>
              ) : (
                detail.commitments.map((c) => (
                  <div
                    key={c.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
                  >
                    <div>
                      <span className="font-medium text-foreground">
                        {c.commitmentCode} ({c.taxYear})
                      </span>{' '}
                      <span className="text-muted-foreground">{f.date(c.signedOn)}</span>
                      <Badge className="ml-2" variant={c.status === 'active' ? 'success' : 'secondary'}>
                        {c.status === 'active' ? t('commitmentStatusActive') : t('commitmentStatusRevoked')}
                      </Badge>
                    </div>
                    {c.status === 'active' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={revokeCommitmentM.isPending}
                        onClick={() => revokeCommitmentM.mutate(c.id)}
                        data-testid="hr-contractor-commitment-revoke"
                      >
                        {t('commitmentRevoke')}
                      </Button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {active && (
        <div className="mt-5 border-t border-border pt-4">
          <h4 className="text-sm font-semibold text-foreground">{t('endSection')}</h4>
          <div className="mt-2 flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="hr-contractor-end-date">{t('endDate')}</Label>
              <Input
                id="hr-contractor-end-date"
                type="date"
                className={PHONE_INPUT_TARGET}
                value={endedOn}
                onChange={(e) => setEndedOn(e.target.value)}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={endM.isPending}
              disabled={!endedOn}
              onClick={() => endM.mutate()}
              data-testid="hr-contractor-end"
            >
              {t('endButton')}
            </Button>
          </div>
          {endM.error && <ErrorText>{errorMessage(endM.error)}</ErrorText>}
        </div>
      )}

      {isOwner && summary.status === 'ended' && !summary.erased && (
        <div className="mt-5 border-t border-border pt-4">
          <h4 className="text-sm font-semibold text-foreground">{t('eraseSection')}</h4>
          <p className="mt-1 text-xs text-muted-foreground">{t('eraseHint')}</p>
          {confirmErase ? (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="destructive"
                className={PHONE_TARGET}
                loading={eraseM.isPending}
                onClick={() => eraseM.mutate()}
                data-testid="hr-contractor-erase-confirm"
              >
                {t('eraseConfirm')}
              </Button>
              <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => setConfirmErase(false)}>
                {t('cancelButton')}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              className={`mt-3 ${PHONE_TARGET}`}
              onClick={() => setConfirmErase(true)}
              data-testid="hr-contractor-erase"
            >
              {t('eraseButton')}
            </Button>
          )}
          {eraseM.error &&
            (isStepUpRequired(eraseM.error) ? (
              <div className="mt-3">
                <StepUpPrompt
                  action={t('eraseStepUp')}
                  onVerified={() => eraseM.mutate()}
                  onCancel={() => eraseM.reset()}
                />
              </div>
            ) : (
              <ErrorText>{errorMessage(eraseM.error)}</ErrorText>
            ))}
        </div>
      )}
    </Card>
  );
}

export function HrContractorsWorkspace({
  initialDetailOverride,
  initialPayoutsOverride,
  initialVietQrOverride,
  initialPostingOverride,
  initialAiOverride,
}: {
  initialDetailOverride?: HrContractorDetail | null | undefined;
  initialPayoutsOverride?: readonly HrContractorPayoutSummary[] | undefined;
  initialVietQrOverride?: HrContractorVietQrResult | null | undefined;
  initialPostingOverride?: HrContractorPostingResult | null | undefined;
  initialAiOverride?: HrContractorAiCheckResult | null | undefined;
} = {}) {
  const t = useTranslations('hrPayroll.contractors');
  const common = useTranslations('common');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  const [entityFilter, setEntityFilter] = useState<string>('');
  const [selectedId, setSelectedId] = useState<string | null>(initialDetailOverride?.id ?? null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<HrContractorSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const orgQ = useQuery({ ...orpc.org.get.queryOptions(), ...ONCE });
  const isOwner = orgQ.data?.role === 'owner';
  const entitiesQ = useQuery({ ...orpc.legalEntities.list.queryOptions(), ...ONCE });
  const entities: readonly LegalEntity[] = entitiesQ.data ?? [];
  const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';

  const listQ = useQuery({
    ...orpc.hr.contractors.list.queryOptions({
      input: {
        ...(entityFilter ? { legalEntityId: entityFilter } : {}),
        status: statusFilter,
        limit: 100,
      },
    }),
    ...ONCE,
  });

  const rows = listQ.data ?? [];
  const selected = rows.find((r) => r.id === selectedId) ?? null;
  const aiLegalEntityId = entityFilter || selected?.legalEntityId || defaultEntityId || undefined;

  const refreshContractors = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.contractors.key() });
  };

  return (
    <div data-testid="hr-contractors-workspace">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {entities.length > 1 && (
            <>
              <Label htmlFor="hr-contractor-entity-filter" className="sr-only">
                {t('legalEntity')}
              </Label>
              <NativeSelect
                id="hr-contractor-entity-filter"
                className={PHONE_SELECT_TARGET}
                value={entityFilter}
                onChange={(e) => setEntityFilter(e.target.value)}
                data-testid="hr-contractor-entity-filter"
              >
                <NativeSelectOption value="">{t('statusAll')}</NativeSelectOption>
                {entities.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </>
          )}
          <Label htmlFor="hr-contractor-status-filter" className="sr-only">
            {t('filterStatus')}
          </Label>
          <NativeSelect
            id="hr-contractor-status-filter"
            className={PHONE_SELECT_TARGET}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            data-testid="hr-contractor-status-filter"
          >
            <NativeSelectOption value="active">{t('statusActive')}</NativeSelectOption>
            <NativeSelectOption value="ended">{t('statusEnded')}</NativeSelectOption>
            <NativeSelectOption value="all">{t('statusAll')}</NativeSelectOption>
          </NativeSelect>
          <Button
            type="button"
            className={PHONE_TARGET}
            onClick={() => {
              setEditing(null);
              setFormOpen((v) => !v);
            }}
            data-testid="hr-contractor-add"
          >
            {t('addButton')}
          </Button>
        </div>
      </div>

      {notice && (
        <div className="mb-4">
          <Notice>
            <div className="flex items-center justify-between gap-2">
              <span>{notice}</span>
              <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={() => setNotice(null)}>
                {common('close')}
              </Button>
            </div>
          </Notice>
        </div>
      )}

      {formOpen && (
        <ContractorFormPanel
          editing={editing}
          entities={entities}
          defaultEntityId={defaultEntityId}
          onSaved={async (contractorId) => {
            setFormOpen(false);
            setEditing(null);
            setSelectedId(contractorId);
            setNotice(t('savedNotice'));
            await refreshContractors();
          }}
          onCancel={() => {
            setFormOpen(false);
            setEditing(null);
          }}
        />
      )}

      {selected && (
        <ContractorDetailPanel
          summary={selected}
          isOwner={isOwner}
          initialDetail={initialDetailOverride?.id === selected.id ? initialDetailOverride : null}
          onMutated={async (msg) => {
            setNotice(msg);
            await refreshContractors();
          }}
          onEdit={() => {
            setEditing(selected);
            setFormOpen(true);
          }}
          onClose={() => setSelectedId(null)}
        />
      )}

      {listQ.isPending ? (
        <TableSkeleton columns={5} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <DataTable
          head={[t('displayName'), t('residencyStatus'), t('commitmentSection'), t('filterStatus'), '']}
          stacked
        >
          {rows.map((r) => (
            <TableRow key={r.id} data-testid="hr-contractor-row">
              <TableCell className="font-medium text-foreground">
                <div>{r.displayName}</div>
                {r.serviceCategory && <div className="text-xs text-muted-foreground">{r.serviceCategory}</div>}
              </TableCell>
              <TableCell data-label={t('residencyStatus')}>
                <Badge variant={r.residencyStatus === 'resident' ? 'secondary' : 'outline'}>
                  {r.residencyStatus === 'resident' ? t('residencyShortResident') : t('residencyShortNonResident')}
                </Badge>
              </TableCell>
              <TableCell data-label={t('commitmentSection')}>
                {r.activeCommitmentYears.length > 0 ? (
                  <Badge variant="success">
                    {t('commitmentBadge', { years: r.activeCommitmentYears.join(', ') })}
                  </Badge>
                ) : (
                  <span className="text-xs text-muted-foreground">{t('noCommitmentBadge')}</span>
                )}
              </TableCell>
              <TableCell data-label={t('filterStatus')}>
                <Badge variant={r.erased ? 'destructive' : r.status === 'active' ? 'brand' : 'secondary'}>
                  {r.erased ? t('erasedBadge') : r.status === 'active' ? t('statusActive') : t('statusEnded')}
                </Badge>
              </TableCell>
              <TableCell className="text-right">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setSelectedId(selectedId === r.id ? null : r.id)}
                  data-testid="hr-contractor-open"
                >
                  {selectedId === r.id ? t('cancelButton') : t('detailTitle')}
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      <HrContractorPayoutsPanel
        contractors={rows}
        entities={entities}
        defaultEntityId={defaultEntityId}
        selectedContractorId={selectedId}
        isGlobalPack={isGlobalPack(orgQ.data)}
        initialPayoutsOverride={initialPayoutsOverride}
        initialVietQrOverride={initialVietQrOverride}
        initialPostingOverride={initialPostingOverride}
      />

      <HrContractorAiPanel
        {...(aiLegalEntityId ? { legalEntityId: aiLegalEntityId } : {})}
        initialResultOverride={initialAiOverride}
      />
    </div>
  );
}
