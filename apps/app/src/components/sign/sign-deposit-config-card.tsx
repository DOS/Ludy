// SPDX-License-Identifier: AGPL-3.0-only
// Envelope detail sidebar card for configuring post-sign VietQR deposit (drafts) and inspecting the frozen snapshot
// plus signer transfer confirmation/receipt after send (#4723). Hidden on hr_contract and meeting_minutes envelopes.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { isZeroAmount } from '../../lib/decimal.ts';
import {
  SIGN_DEPOSIT_DUE_DAYS_MAX,
  SIGN_DEPOSIT_MEMO_TOKEN_PATTERN,
  SIGN_DEPOSIT_NOTE_MAX,
  signApi,
  type SignDepositAmountMode,
  type SignEnvelopeDepositRecordContract,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';

const WHOLE_VND_INPUT_RE = /^[0-9]+(?:\.0{1,4})?$/;

export interface SignDepositFieldOption {
  fieldKey?: string | null | undefined;
  label?: string | null | undefined;
  fieldType: string;
}

export interface SignDepositConfigCardProps {
  slug: string;
  envelopeId: string;
  envelopeStatus: string;
  sourceKind: string;
  canEditDraft: boolean;
  deposit: SignEnvelopeDepositRecordContract | null;
  fields?: readonly SignDepositFieldOption[];
  onDownloadFile?: (fileId: string, filename: string) => void;
}

export function signEnvelopeDetailQueryKey(envelopeId: string): readonly ['sign', 'envelope', string] {
  return ['sign', 'envelope', envelopeId];
}

export function shouldSyncDepositConfigForm(params: {
  prevEnvelopeId: string;
  envelopeId: string;
  dirty: boolean;
}): boolean {
  return params.prevEnvelopeId !== params.envelopeId || !params.dirty;
}

export function SignDepositConfigCard({
  slug,
  envelopeId,
  envelopeStatus,
  sourceKind,
  canEditDraft,
  deposit,
  fields,
  onDownloadFile,
}: SignDepositConfigCardProps) {
  const t = useTranslations('sign.depositConfig');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();

  const isConfidential = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
  const isDraft = envelopeStatus === 'draft';

  const formulaFieldOptions = (() => {
    const optionMap = new Map<string, { fieldKey: string; label?: string | null | undefined; fieldType: string }>();
    for (const field of fields ?? []) {
      if (
        field.fieldKey &&
        (field.fieldType === 'number' || field.fieldType === 'formula' || field.fieldType === 'pricing_table')
      ) {
        optionMap.set(field.fieldKey, { fieldKey: field.fieldKey, label: field.label, fieldType: field.fieldType });
      }
    }
    if (deposit?.formulaFieldKey && !optionMap.has(deposit.formulaFieldKey)) {
      optionMap.set(deposit.formulaFieldKey, { fieldKey: deposit.formulaFieldKey, label: null, fieldType: 'formula' });
    }
    return Array.from(optionMap.values());
  })();

  const profileQuery = useQuery({
    queryKey: ['sign', 'deposit-profile', slug],
    queryFn: () => signApi.getDepositProfile(),
    enabled: !isConfidential && isDraft && canEditDraft,
  });

  const [editing, setEditing] = useState(Boolean(deposit));
  const [dirty, setDirty] = useState(false);
  const prevEnvelopeIdRef = useRef(envelopeId);
  const [amountMode, setAmountMode] = useState<SignDepositAmountMode>(deposit?.amountMode ?? 'fixed');
  const [amountInput, setAmountInput] = useState(deposit?.amount ?? '');
  const [formulaFieldKey, setFormulaFieldKey] = useState(deposit?.formulaFieldKey ?? '');
  const [depositPercentInput, setDepositPercentInput] = useState(
    deposit?.depositPercent !== null && deposit?.depositPercent !== undefined ? String(deposit.depositPercent) : '',
  );
  const [dueDaysInput, setDueDaysInput] = useState(deposit?.dueDays !== null && deposit?.dueDays !== undefined ? String(deposit.dueDays) : '');
  const [memoTokenInput, setMemoTokenInput] = useState(deposit?.memoToken ?? '');
  const [noteInput, setNoteInput] = useState(deposit?.note ?? '');
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    const shouldSync = shouldSyncDepositConfigForm({
      prevEnvelopeId: prevEnvelopeIdRef.current,
      envelopeId,
      dirty,
    });
    prevEnvelopeIdRef.current = envelopeId;
    if (!shouldSync) return;
    setDirty(false);
    setEditing(Boolean(deposit));
    setAmountMode(deposit?.amountMode ?? 'fixed');
    setAmountInput(deposit?.amount ?? '');
    setFormulaFieldKey(deposit?.formulaFieldKey ?? '');
    setDepositPercentInput(
      deposit?.depositPercent !== null && deposit?.depositPercent !== undefined ? String(deposit.depositPercent) : '',
    );
    setDueDaysInput(deposit?.dueDays !== null && deposit?.dueDays !== undefined ? String(deposit.dueDays) : '');
    setMemoTokenInput(deposit?.memoToken ?? '');
    setNoteInput(deposit?.note ?? '');
    setLocalError(null);
  }, [envelopeId, deposit, dirty]);

  const invalidateEnvelope = async () => {
    await queryClient.invalidateQueries({ queryKey: signEnvelopeDetailQueryKey(envelopeId) });
  };

  const saveMutation = useMutation({
    mutationFn: () => {
      const trimmedDue = dueDaysInput.trim();
      const trimmedMemo = memoTokenInput.trim().toUpperCase();
      const trimmedNote = noteInput.trim();
      const baseFields = {
        envelopeId,
        dueDays: trimmedDue ? Number.parseInt(trimmedDue, 10) : null,
        ...(trimmedMemo ? { memoToken: trimmedMemo } : {}),
        note: trimmedNote || null,
      };
      if (amountMode === 'formula') {
        const trimmedKey = formulaFieldKey.trim();
        const trimmedPercent = depositPercentInput.trim();
        const parsedPercent = /^[0-9]+$/.test(trimmedPercent) ? Number.parseInt(trimmedPercent, 10) : Number.NaN;
        if (!trimmedKey) {
          return Promise.reject(new Error(t('invalidFormulaField')));
        }
        if (!Number.isInteger(parsedPercent) || parsedPercent < 1 || parsedPercent > 100) {
          return Promise.reject(new Error(t('invalidDepositPercent')));
        }
        return signApi.setEnvelopeDeposit({
          ...baseFields,
          amountMode: 'formula',
          formulaFieldKey: trimmedKey,
          depositPercent: parsedPercent,
        });
      }
      return signApi.setEnvelopeDeposit({
        ...baseFields,
        amountMode: 'fixed',
        amount: amountInput.trim(),
      });
    },
    onSuccess: async () => {
      setDirty(false);
      toast(t('savedToast'));
      await invalidateEnvelope();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const clearMutation = useMutation({
    mutationFn: () => signApi.clearEnvelopeDeposit(envelopeId),
    onSuccess: async () => {
      setDirty(false);
      toast(t('clearedToast'));
      setEditing(false);
      setAmountMode('fixed');
      setAmountInput('');
      setFormulaFieldKey('');
      setDepositPercentInput('');
      setDueDaysInput('');
      setMemoTokenInput('');
      setNoteInput('');
      await invalidateEnvelope();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  if (isConfidential) return null;
  if (!isDraft && !deposit) return null;
  if (isDraft && !canEditDraft && !deposit) return null;

  const handleSave = (event: FormEvent) => {
    event.preventDefault();
    if (saveMutation.isPending || clearMutation.isPending) return;
    setLocalError(null);
    if (amountMode === 'formula') {
      const selectedKey = formulaFieldKey.trim();
      const isValidOption =
        formulaFieldOptions.some((option) => option.fieldKey === selectedKey) ||
        deposit?.formulaFieldKey === selectedKey;
      if (!selectedKey || !isValidOption) {
        setLocalError(t('invalidFormulaField'));
        return;
      }
      const trimmedPercent = depositPercentInput.trim();
      if (!/^[0-9]+$/.test(trimmedPercent)) {
        setLocalError(t('invalidDepositPercent'));
        return;
      }
      const parsedPercent = Number.parseInt(trimmedPercent, 10);
      if (parsedPercent < 1 || parsedPercent > 100) {
        setLocalError(t('invalidDepositPercent'));
        return;
      }
    } else {
      const trimmedAmount = amountInput.trim();
      if (!WHOLE_VND_INPUT_RE.test(trimmedAmount) || isZeroAmount(trimmedAmount)) {
        setLocalError(t('invalidAmount'));
        return;
      }
    }
    const trimmedDue = dueDaysInput.trim();
    if (trimmedDue) {
      if (!/^[0-9]+$/.test(trimmedDue)) {
        setLocalError(t('invalidDueDays'));
        return;
      }
      const parsedDue = Number.parseInt(trimmedDue, 10);
      if (parsedDue < 0 || parsedDue > SIGN_DEPOSIT_DUE_DAYS_MAX) {
        setLocalError(t('invalidDueDays'));
        return;
      }
    }
    const trimmedMemo = memoTokenInput.trim().toUpperCase();
    if (trimmedMemo && !SIGN_DEPOSIT_MEMO_TOKEN_PATTERN.test(trimmedMemo)) {
      setLocalError(t('invalidMemoToken'));
      return;
    }
    saveMutation.mutate();
  };

  const handleCopy = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    toast(ok ? t('copiedToast') : t('copyFailedToast'), ok ? undefined : 'error');
  };

  const formatDepositAmount = (record: SignEnvelopeDepositRecordContract): string => {
    if (record.amount !== null) {
      return f.money(record.amount, 'VND');
    }
    return t('formulaPendingValue', {
      percent: String(record.depositPercent ?? 0),
      fieldKey: record.formulaFieldKey ?? '',
    });
  };

  if (!isDraft && deposit) {
    return (
      <Card data-testid="sign-envelope-deposit-snapshot-card">
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
            <Badge variant={deposit.signerNoticeAt ? 'success' : 'secondary'}>
              {deposit.signerNoticeAt ? t('noticeReceivedBadge') : t('awaitingTransferBadge')}
            </Badge>
          </div>
          <CardDescription className="text-xs">{t('frozenHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <dl className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('amountLabel')}</dt>
              <dd className="text-right font-sans font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="sign-deposit-snapshot-amount">
                {formatDepositAmount(deposit)}
              </dd>
            </div>
            {deposit.amountMode === 'formula' && deposit.formulaFieldKey && deposit.depositPercent !== null ? (
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('formulaRuleLabel')}</dt>
                <dd className="text-right font-mono text-foreground">
                  {t('formulaConfigSummary', {
                    percent: String(deposit.depositPercent),
                    fieldKey: deposit.formulaFieldKey,
                  })}
                </dd>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">{t('memoTokenLabel')}</dt>
              <dd className="flex items-center gap-1.5">
                <span className="font-mono font-semibold text-foreground" data-testid="sign-deposit-snapshot-memo">
                  {deposit.memoToken}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 px-2 text-xs"
                  aria-label={t('copyMemoAria')}
                  onClick={() => void handleCopy(deposit.memoToken)}
                >
                  {t('copyButton')}
                </Button>
              </dd>
            </div>
            {deposit.dueDays !== null ? (
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('dueDaysSummaryLabel')}</dt>
                <dd className="text-foreground">{t('dueDaysSummaryValue', { days: String(deposit.dueDays) })}</dd>
              </div>
            ) : null}
            {deposit.snapshotBankName ? (
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('bankSnapshotLabel')}</dt>
                <dd className="text-right text-foreground">
                  {deposit.snapshotBankName} ({deposit.snapshotAccountNumber})
                </dd>
              </div>
            ) : null}
            {deposit.snapshotAccountHolder ? (
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{t('holderSnapshotLabel')}</dt>
                <dd className="text-right text-foreground">{deposit.snapshotAccountHolder}</dd>
              </div>
            ) : null}
            {deposit.note ? (
              <div className="rounded border bg-muted/30 p-2 text-foreground">
                <span className="font-medium">{t('noteLabel')}: </span>
                {deposit.note}
              </div>
            ) : null}
          </dl>

          {deposit.signerNoticeAt ? (
            <div className="space-y-1.5 rounded border border-border bg-muted/20 p-2.5" data-testid="sign-deposit-signer-notice-box">
              <p className="font-medium text-foreground">
                {t('signerNoticedAt', { date: f.date(deposit.signerNoticeAt.slice(0, 10)) })}
              </p>
              {deposit.signerNoticeNote ? (
                <p className="text-muted-foreground">{deposit.signerNoticeNote}</p>
              ) : null}
              {deposit.signerProofFileId && onDownloadFile ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="w-full"
                  onClick={() => onDownloadFile(deposit.signerProofFileId!, deposit.signerProofFilename ?? 'deposit-receipt.png')}
                  data-testid="sign-deposit-proof-download-btn"
                >
                  {t('downloadProof', { filename: deposit.signerProofFilename ?? 'receipt' })}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
    );
  }

  const profileMissing = !deposit?.depositProfileId && profileQuery.isSuccess && !profileQuery.data.profile;

  return (
    <Card data-testid="sign-envelope-deposit-config-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
        <CardDescription className="text-xs">{t('draftHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {!canEditDraft && deposit ? (
          <dl className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('amountLabel')}</dt>
              <dd className="text-right font-sans font-semibold tabular-nums whitespace-nowrap text-foreground">{formatDepositAmount(deposit)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('memoTokenLabel')}</dt>
              <dd className="font-mono text-foreground">{deposit.memoToken}</dd>
            </div>
          </dl>
        ) : !editing ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 w-full"
            onClick={() => {
              setDirty(true);
              setEditing(true);
            }}
            data-testid="sign-deposit-enable-btn"
          >
            {t('enableButton')}
          </Button>
        ) : (
          <>
            {profileMissing ? (
              <Alert data-testid="sign-deposit-missing-profile-alert">
                <AlertDescription className="text-xs">
                  {t('missingProfileWarning')}{' '}
                  <Link
                    to="/$slug/sign/settings"
                    params={{ slug }}
                    hash="sign-deposit-profile"
                    className="text-link underline"
                  >
                    {t('openSettingsLink')}
                  </Link>
                </AlertDescription>
              </Alert>
            ) : null}

            <form onSubmit={handleSave} className="space-y-2.5" data-testid="sign-envelope-deposit-form">
              <div className="space-y-1">
                <span id={`${idPrefix}-mode-label`} className="block text-xs font-medium leading-none">
                  {t('modeLabel')}
                </span>
                <div
                  className="grid grid-cols-2 gap-1.5"
                  role="group"
                  aria-labelledby={`${idPrefix}-mode-label`}
                >
                  <Button
                    id={`${idPrefix}-mode-fixed`}
                    type="button"
                    size="sm"
                    variant={amountMode === 'fixed' ? 'default' : 'outline'}
                    aria-pressed={amountMode === 'fixed'}
                    className="min-h-11"
                    disabled={saveMutation.isPending}
                    onClick={() => {
                      setDirty(true);
                      setAmountMode('fixed');
                      setLocalError(null);
                    }}
                    data-testid="sign-deposit-mode-fixed"
                  >
                    {t('modeFixed')}
                  </Button>
                  <Button
                    id={`${idPrefix}-mode-formula`}
                    type="button"
                    size="sm"
                    variant={amountMode === 'formula' ? 'default' : 'outline'}
                    aria-pressed={amountMode === 'formula'}
                    className="min-h-11"
                    disabled={saveMutation.isPending}
                    onClick={() => {
                      setDirty(true);
                      setAmountMode('formula');
                      if (!formulaFieldKey && formulaFieldOptions[0]) {
                        setFormulaFieldKey(formulaFieldOptions[0].fieldKey);
                      }
                      setLocalError(null);
                    }}
                    data-testid="sign-deposit-mode-formula"
                  >
                    {t('modeFormula')}
                  </Button>
                </div>
              </div>

              {amountMode === 'formula' ? (
                <div className="space-y-2">
                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-formula-field`} className="text-xs">
                      {t('formulaFieldLabel')}
                    </Label>
                    {formulaFieldOptions.length > 0 ? (
                      <NativeSelect
                        id={`${idPrefix}-formula-field`}
                        className="min-h-11 w-full font-mono text-xs"
                        value={formulaFieldKey}
                        disabled={saveMutation.isPending}
                        onChange={(e) => {
                          setDirty(true);
                          setFormulaFieldKey(e.target.value);
                        }}
                        data-testid="sign-deposit-formula-field-select"
                      >
                        <NativeSelectOption value="">{t('formulaFieldPlaceholder')}</NativeSelectOption>
                        {formulaFieldOptions.map((option) => (
                          <NativeSelectOption key={option.fieldKey} value={option.fieldKey}>
                            {option.label ? `${option.label} (${option.fieldKey})` : option.fieldKey}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    ) : (
                      <p className="rounded border border-border bg-muted/30 p-2 text-muted-foreground" data-testid="sign-deposit-no-formula-fields">
                        {t('noFormulaFieldsHint')}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-percent`} className="text-xs">
                      {t('depositPercentLabel')}
                    </Label>
                    <Input
                      id={`${idPrefix}-percent`}
                      type="number"
                      min={1}
                      max={100}
                      className="min-h-11 tabular-nums"
                      value={depositPercentInput}
                      placeholder="30"
                      disabled={saveMutation.isPending}
                      onChange={(e) => {
                        setDirty(true);
                        setDepositPercentInput(e.target.value);
                      }}
                      data-testid="sign-deposit-percent-input"
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-amount`} className="text-xs">
                    {t('amountLabel')} (VND)
                  </Label>
                  <Input
                    id={`${idPrefix}-amount`}
                    className="min-h-11 tabular-nums"
                    value={amountInput}
                    placeholder="5000000"
                    disabled={saveMutation.isPending}
                    onChange={(e) => {
                      setDirty(true);
                      setAmountInput(e.target.value);
                    }}
                    data-testid="sign-deposit-amount-input"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-due`} className="text-xs">
                    {t('dueDaysLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-due`}
                    type="number"
                    min={0}
                    max={SIGN_DEPOSIT_DUE_DAYS_MAX}
                    className="max-md:min-h-11"
                    value={dueDaysInput}
                    placeholder="3"
                    disabled={saveMutation.isPending}
                    onChange={(e) => {
                      setDirty(true);
                      setDueDaysInput(e.target.value);
                    }}
                    data-testid="sign-deposit-due-days-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-memo`} className="text-xs">
                    {t('memoTokenOptionalLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-memo`}
                    className="font-mono uppercase max-md:min-h-11"
                    value={memoTokenInput}
                    placeholder="CK-..."
                    maxLength={15}
                    disabled={saveMutation.isPending}
                    onChange={(e) => {
                      setDirty(true);
                      setMemoTokenInput(e.target.value);
                    }}
                    data-testid="sign-deposit-memo-input"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-note`} className="text-xs">
                  {t('noteLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-note`}
                  className="max-md:min-h-11"
                  value={noteInput}
                  maxLength={SIGN_DEPOSIT_NOTE_MAX}
                  placeholder={t('notePlaceholder')}
                  disabled={saveMutation.isPending}
                  onChange={(e) => {
                    setDirty(true);
                    setNoteInput(e.target.value);
                  }}
                  data-testid="sign-deposit-note-input"
                />
              </div>

              {localError ? <ErrorText>{localError}</ErrorText> : null}

              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  size="sm"
                  className="min-h-11"
                  loading={saveMutation.isPending}
                  disabled={clearMutation.isPending}
                  data-testid="sign-deposit-save-btn"
                >
                  {t('saveButton')}
                </Button>
                {deposit ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11"
                    loading={clearMutation.isPending}
                    disabled={saveMutation.isPending}
                    onClick={() => clearMutation.mutate()}
                    data-testid="sign-deposit-remove-btn"
                  >
                    {t('removeButton')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11"
                    disabled={saveMutation.isPending}
                    onClick={() => {
                      setDirty(false);
                      setEditing(false);
                    }}
                  >
                    {common('cancel')}
                  </Button>
                )}
              </div>
            </form>
          </>
        )}
      </CardContent>
    </Card>
  );
}
