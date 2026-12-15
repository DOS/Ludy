// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11C (S11-3, #6515): Employee self-service profile/bank-change requests and
// employment/income verification letter requests with PDF download & Ludy Sign handoff.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_EMPLOYMENT_LETTER_KINDS,
  HR_EMPLOYMENT_LETTER_STATUSES,
  HR_PROFILE_CHANGE_KINDS,
  HR_PROFILE_CHANGE_STATUSES,
  type HrEmploymentLetterKind,
  type HrEmploymentLetterStatus,
  type HrEmploymentLetterView,
  type HrProfileChangeKind,
  type HrProfileChangeStatus,
  type HrProfileChangeView,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { bankByCode } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { BankSelect, bankLabel } from './bank-select.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { CardSkeleton, Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { uploadSignPdf } from '../lib/sign-api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export interface HrSelfProfileChangePrefill {
  key: number;
  requestKind: HrProfileChangeKind;
  reason?: string;
}

export interface HrSelfEmploymentLetterPrefill {
  key: number;
  letterKind: HrEmploymentLetterKind;
  includeSalary: boolean;
  purpose?: string;
}

const PROFILE_CHANGE_BADGE: Record<HrProfileChangeStatus, 'warning' | 'success' | 'destructive' | 'outline'> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const LETTER_BADGE: Record<HrEmploymentLetterStatus, 'warning' | 'secondary' | 'success' | 'destructive' | 'outline'> = {
  pending: 'warning',
  approved: 'secondary',
  issued: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

function decodeBase64Pdf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function triggerPdfDownload(filename: string, pdfBase64: string): void {
  const bytes = decodeBase64Pdf(pdfBase64);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const blob = new Blob([buffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function invalidateStage11cQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.hr.self.profileChanges.get.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.self.letters.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.self.profile.get.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.profileChanges.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.employmentLetters.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.list.key() });
  if (typeof orpc.hr?.self?.hub?.key === 'function') {
    void queryClient.invalidateQueries({ queryKey: orpc.hr.self.hub.key() });
  }
}

function formatProposedChangeSummary(
  row: HrProfileChangeView,
  tKind: (kind: HrProfileChangeKind) => string,
  tMaskedBank: (bank: string, masked: string) => string,
  tBankSealed: (bank: string) => string,
): string {
  if (row.requestKind === 'bank_account') {
    const bankDisplay = row.proposedBankName || row.proposedBankCode || tKind('bank_account');
    if (row.proposedBankAccountMasked) {
      return tMaskedBank(bankDisplay, row.proposedBankAccountMasked);
    }
    return tBankSealed(bankDisplay);
  }
  if (row.requestKind === 'contact') return row.proposedPhone ?? '-';
  if (row.requestKind === 'address') return row.proposedAddress ?? '-';
  return row.proposedEmergencyContact ?? '-';
}

export function HrSelfProfileLettersCard({
  linked,
  prefillProfileChange,
  prefillEmploymentLetter,
}: {
  linked: boolean;
  prefillProfileChange?: HrSelfProfileChangePrefill | null;
  prefillEmploymentLetter?: HrSelfEmploymentLetterPrefill | null;
}) {
  const t = useTranslations('hrMy.profileLetters');
  const f = useFormat();

  const [requestKind, setRequestKind] = useState<HrProfileChangeKind>('contact');
  const [bankCode, setBankCode] = useState('');
  const [bankAccountNumber, setBankAccountNumber] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [emergencyContact, setEmergencyContact] = useState('');
  const [profileReason, setProfileReason] = useState('');
  const [profileSubmitSuccess, setProfileSubmitSuccess] = useState(false);

  const [letterKind, setLetterKind] = useState<HrEmploymentLetterKind>('employment_verification');
  const [includeSalary, setIncludeSalary] = useState(false);
  const [purpose, setPurpose] = useState('');
  const [letterSubmitSuccess, setLetterSubmitSuccess] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [downloadingLetterId, setDownloadingLetterId] = useState<string | null>(null);

  useEffect(() => {
    if (!prefillProfileChange) return;
    setRequestKind(prefillProfileChange.requestKind);
    if (prefillProfileChange.reason) setProfileReason(prefillProfileChange.reason);
    setProfileSubmitSuccess(false);
  }, [prefillProfileChange]);

  useEffect(() => {
    if (!prefillEmploymentLetter) return;
    setLetterKind(prefillEmploymentLetter.letterKind);
    setIncludeSalary(prefillEmploymentLetter.letterKind === 'income_verification' && prefillEmploymentLetter.includeSalary);
    if (prefillEmploymentLetter.purpose) setPurpose(prefillEmploymentLetter.purpose);
    setLetterSubmitSuccess(false);
  }, [prefillEmploymentLetter]);

  const profileQ = useQuery({
    ...orpc.hr.self.profileChanges.get.queryOptions({ input: {} }),
    enabled: linked,
    ...ONCE,
  });

  const lettersQ = useQuery({
    ...orpc.hr.self.letters.list.queryOptions({ input: { limit: 50 } }),
    enabled: linked,
    ...ONCE,
  });

  const submitProfileMut = useMutation({
    mutationFn: () => {
      const selectedBank = bankCode ? bankByCode(bankCode) : undefined;
      return client.hr.self.profileChanges.submit({
        requestKind,
        ...(requestKind === 'bank_account'
          ? {
              bankCode,
              ...(selectedBank ? { bankName: bankLabel(selectedBank) } : {}),
              bankAccountNumber: bankAccountNumber.trim(),
            }
          : {}),
        ...(requestKind === 'contact' ? { phone: phone.trim() } : {}),
        ...(requestKind === 'address' ? { address: address.trim() } : {}),
        ...(requestKind === 'emergency_contact' ? { emergencyContact: emergencyContact.trim() } : {}),
        ...(profileReason.trim() ? { reason: profileReason.trim() } : {}),
      });
    },
    onSuccess: () => {
      setBankCode('');
      setBankAccountNumber('');
      setPhone('');
      setAddress('');
      setEmergencyContact('');
      setProfileReason('');
      setProfileSubmitSuccess(true);
      invalidateStage11cQueries();
    },
  });

  const cancelProfileMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.profileChanges.cancel({ requestId }),
    onSuccess: invalidateStage11cQueries,
  });

  const submitLetterMut = useMutation({
    mutationFn: () =>
      client.hr.self.letters.submit({
        letterKind,
        includeSalary: letterKind === 'income_verification' ? includeSalary : false,
        ...(purpose.trim() ? { purpose: purpose.trim() } : {}),
      }),
    onSuccess: () => {
      setPurpose('');
      setIncludeSalary(false);
      setLetterSubmitSuccess(true);
      invalidateStage11cQueries();
    },
  });

  const cancelLetterMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.letters.cancel({ requestId }),
    onSuccess: invalidateStage11cQueries,
  });

  if (!linked) return null;

  const profileState = profileQ.data;
  const currentBank = profileState?.bankCode ? bankByCode(profileState.bankCode) : undefined;
  const profileRequests: readonly HrProfileChangeView[] = profileState?.requests ?? [];
  const letterRequests: readonly HrEmploymentLetterView[] = lettersQ.data ?? [];

  const canSubmitProfile =
    !submitProfileMut.isPending &&
    ((requestKind === 'bank_account' && bankCode.trim() !== '' && bankAccountNumber.trim().length >= 6) ||
      (requestKind === 'contact' && phone.trim().length >= 6) ||
      (requestKind === 'address' && address.trim() !== '') ||
      (requestKind === 'emergency_contact' && emergencyContact.trim().length >= 3));

  const submitProfile = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSubmitProfile) return;
    setProfileSubmitSuccess(false);
    submitProfileMut.mutate();
  };

  const submitLetter = (ev: FormEvent) => {
    ev.preventDefault();
    if (submitLetterMut.isPending) return;
    setLetterSubmitSuccess(false);
    submitLetterMut.mutate();
  };

  const handleDownloadLetterPdf = async (requestId: string) => {
    setPdfError(null);
    setDownloadingLetterId(requestId);
    try {
      const res = await client.hr.self.letters.pdf({ requestId, includeSignTags: false });
      triggerPdfDownload(res.filename, res.pdfBase64);
    } catch (err) {
      setPdfError(errorMessage(err));
    } finally {
      setDownloadingLetterId(null);
    }
  };

  return (
    <div className="mt-6 grid gap-4 lg:grid-cols-2" data-testid="hr-my-stage11c-cards">
      <Card className="block space-y-4 p-4" data-testid="hr-my-profile-change-card">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('profileTitle')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('profileSubtitle')}</p>
        </div>

        {profileQ.isPending ? (
          <CardSkeleton />
        ) : profileQ.error ? (
          <ErrorText>{errorMessage(profileQ.error)}</ErrorText>
        ) : (
          profileState && (
            <div className="grid gap-2 rounded-md border bg-muted/20 p-3 text-xs sm:grid-cols-2" data-testid="hr-my-current-profile">
              <div>
                <p className="text-muted-foreground">{t('currentPhone')}</p>
                <p className="font-medium text-foreground">{profileState.phone ?? t('notProvided')}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{t('currentEmergencyContact')}</p>
                <p className="font-medium text-foreground">{profileState.emergencyContact ?? t('notProvided')}</p>
              </div>
              <div className="sm:col-span-2">
                <p className="text-muted-foreground">{t('currentAddress')}</p>
                <p className="font-medium text-foreground">{profileState.address ?? t('notProvided')}</p>
              </div>
              <div className="sm:col-span-2">
                <p className="text-muted-foreground">{t('currentBank')}</p>
                <p className="font-medium text-foreground">
                  {currentBank
                    ? `${bankLabel(currentBank)}${profileState.hasBankAccount ? ` (${t('bankAccountOnFile')})` : ''}`
                    : profileState.bankCode ?? t('notProvided')}
                </p>
              </div>
            </div>
          )
        )}

        <form className="space-y-3" onSubmit={submitProfile} data-testid="hr-my-profile-change-form">
          <div className="space-y-1">
            <Label htmlFor="hr-my-profile-kind">{t('requestKindLabel')}</Label>
            <NativeSelect
              id="hr-my-profile-kind"
              className={PHONE_TARGET}
              value={requestKind}
              onChange={(ev) => {
                setRequestKind(ev.target.value as HrProfileChangeKind);
                setProfileSubmitSuccess(false);
              }}
              data-testid="hr-my-profile-kind"
            >
              {HR_PROFILE_CHANGE_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`kinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {requestKind === 'bank_account' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="hr-my-profile-bank">{t('bankLabel')}</Label>
                <BankSelect id="hr-my-profile-bank" value={bankCode} onChange={setBankCode} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="hr-my-profile-bank-account">{t('bankAccountLabel')}</Label>
                <Input
                  id="hr-my-profile-bank-account"
                  className={PHONE_TARGET}
                  autoComplete="off"
                  maxLength={32}
                  placeholder={t('bankAccountPlaceholder')}
                  value={bankAccountNumber}
                  onChange={(ev) => setBankAccountNumber(ev.target.value)}
                  data-testid="hr-my-profile-bank-account"
                />
              </div>
            </div>
          )}

          {requestKind === 'contact' && (
            <div className="space-y-1">
              <Label htmlFor="hr-my-profile-phone">{t('phoneLabel')}</Label>
              <Input
                id="hr-my-profile-phone"
                className={PHONE_TARGET}
                maxLength={40}
                placeholder={t('phonePlaceholder')}
                value={phone}
                onChange={(ev) => setPhone(ev.target.value)}
                data-testid="hr-my-profile-phone"
              />
            </div>
          )}

          {requestKind === 'address' && (
            <div className="space-y-1">
              <Label htmlFor="hr-my-profile-address">{t('addressLabel')}</Label>
              <Input
                id="hr-my-profile-address"
                className={PHONE_TARGET}
                maxLength={500}
                placeholder={t('addressPlaceholder')}
                value={address}
                onChange={(ev) => setAddress(ev.target.value)}
                data-testid="hr-my-profile-address"
              />
            </div>
          )}

          {requestKind === 'emergency_contact' && (
            <div className="space-y-1">
              <Label htmlFor="hr-my-profile-emergency">{t('emergencyLabel')}</Label>
              <Input
                id="hr-my-profile-emergency"
                className={PHONE_TARGET}
                maxLength={200}
                placeholder={t('emergencyPlaceholder')}
                value={emergencyContact}
                onChange={(ev) => setEmergencyContact(ev.target.value)}
                data-testid="hr-my-profile-emergency"
              />
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="hr-my-profile-reason">{t('reasonLabel')}</Label>
            <Input
              id="hr-my-profile-reason"
              className={PHONE_TARGET}
              maxLength={1000}
              placeholder={t('reasonPlaceholder')}
              value={profileReason}
              onChange={(ev) => setProfileReason(ev.target.value)}
              data-testid="hr-my-profile-reason"
            />
          </div>

          <Button
            type="submit"
            className={PHONE_TARGET}
            loading={submitProfileMut.isPending}
            disabled={!canSubmitProfile}
            data-testid="hr-my-profile-submit"
          >
            {t('submitProfileChange')}
          </Button>
          {submitProfileMut.error && <ErrorText>{errorMessage(submitProfileMut.error)}</ErrorText>}
          {profileSubmitSuccess && (
            <p className="text-xs text-foreground" data-testid="hr-my-profile-submit-success">
              {t('profileSubmitted')}
            </p>
          )}
        </form>

        <div className="space-y-2 border-t pt-3">
          <h3 className="text-sm font-medium text-foreground">{t('profileRequestsTitle')}</h3>
          {cancelProfileMut.error && <ErrorText>{errorMessage(cancelProfileMut.error)}</ErrorText>}
          {profileRequests.length === 0 ? (
            <Empty title={t('profileRequestsEmpty')} />
          ) : (
            <div className="space-y-2">
              {profileRequests.map((req) => (
                <div
                  key={req.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2.5 text-xs"
                  data-testid="hr-my-profile-request-row"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{t(`kinds.${req.requestKind}`)}</span>
                      <Badge variant={PROFILE_CHANGE_BADGE[req.status]}>{t(`profileStatuses.${req.status}`)}</Badge>
                    </div>
                    <p className="text-muted-foreground">
                      {formatProposedChangeSummary(
                        req,
                        (k) => t(`kinds.${k}`),
                        (bank, masked) => t('maskedBankSummary', { bank, masked }),
                        (bank) => t('sealedBankSummary', { bank }),
                      )}
                    </p>
                    {req.reason && <p className="text-subtle-foreground">{req.reason}</p>}
                    {req.decisionNote && <p className="text-subtle-foreground">{req.decisionNote}</p>}
                  </div>
                  {req.status === 'pending' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={cancelProfileMut.isPending && cancelProfileMut.variables === req.id}
                      onClick={() => cancelProfileMut.mutate(req.id)}
                      data-testid="hr-my-profile-cancel"
                    >
                      {t('cancel')}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      <Card className="block space-y-4 p-4" data-testid="hr-my-employment-letter-card">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('letterTitle')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('letterSubtitle')}</p>
        </div>

        <form className="space-y-3" onSubmit={submitLetter} data-testid="hr-my-letter-form">
          <div className="space-y-1">
            <Label htmlFor="hr-my-letter-kind">{t('letterKindLabel')}</Label>
            <NativeSelect
              id="hr-my-letter-kind"
              className={PHONE_TARGET}
              value={letterKind}
              onChange={(ev) => {
                const next = ev.target.value as HrEmploymentLetterKind;
                setLetterKind(next);
                if (next !== 'income_verification') setIncludeSalary(false);
                setLetterSubmitSuccess(false);
              }}
              data-testid="hr-my-letter-kind"
            >
              {HR_EMPLOYMENT_LETTER_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`letterKinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {letterKind === 'income_verification' && (
            <label
              htmlFor="hr-my-letter-include-salary"
              className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs text-foreground"
            >
              <Checkbox
                id="hr-my-letter-include-salary"
                checked={includeSalary}
                onCheckedChange={(checked) => setIncludeSalary(Boolean(checked))}
                data-testid="hr-my-letter-include-salary"
              />
              <span>{t('includeSalaryLabel')}</span>
            </label>
          )}

          <div className="space-y-1">
            <Label htmlFor="hr-my-letter-purpose">{t('purposeLabel')}</Label>
            <Input
              id="hr-my-letter-purpose"
              className={PHONE_TARGET}
              maxLength={500}
              placeholder={t('purposePlaceholder')}
              value={purpose}
              onChange={(ev) => setPurpose(ev.target.value)}
              data-testid="hr-my-letter-purpose"
            />
          </div>

          <Button
            type="submit"
            className={PHONE_TARGET}
            loading={submitLetterMut.isPending}
            data-testid="hr-my-letter-submit"
          >
            {t('submitLetter')}
          </Button>
          {submitLetterMut.error && <ErrorText>{errorMessage(submitLetterMut.error)}</ErrorText>}
          {letterSubmitSuccess && (
            <p className="text-xs text-foreground" data-testid="hr-my-letter-submit-success">
              {t('letterSubmitted')}
            </p>
          )}
        </form>

        <div className="space-y-2 border-t pt-3">
          <h3 className="text-sm font-medium text-foreground">{t('letterRequestsTitle')}</h3>
          {pdfError && <ErrorText>{pdfError}</ErrorText>}
          {cancelLetterMut.error && <ErrorText>{errorMessage(cancelLetterMut.error)}</ErrorText>}
          {lettersQ.isPending ? (
            <CardSkeleton />
          ) : lettersQ.error ? (
            <ErrorText>{errorMessage(lettersQ.error)}</ErrorText>
          ) : letterRequests.length === 0 ? (
            <Empty title={t('letterRequestsEmpty')} />
          ) : (
            <div className="space-y-2">
              {letterRequests.map((req) => (
                <div
                  key={req.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2.5 text-xs"
                  data-testid="hr-my-letter-request-row"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{t(`letterKinds.${req.letterKind}`)}</span>
                      <Badge variant={LETTER_BADGE[req.status]}>{t(`letterStatuses.${req.status}`)}</Badge>
                      {req.includeSalary && <Badge variant="outline">{t('salaryIncludedBadge')}</Badge>}
                      {req.signEnvelopeId && <Badge variant="secondary">{t('esignAttachedBadge')}</Badge>}
                    </div>
                    <p className="text-subtle-foreground">{f.date(req.createdAt)}</p>
                    {req.purpose && <p className="text-muted-foreground">{req.purpose}</p>}
                    {req.decisionNote && <p className="text-subtle-foreground">{req.decisionNote}</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(req.status === 'approved' || req.status === 'issued') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={downloadingLetterId === req.id}
                        onClick={() => void handleDownloadLetterPdf(req.id)}
                        data-testid="hr-my-letter-download-pdf"
                      >
                        {t('downloadPdf')}
                      </Button>
                    )}
                    {req.status === 'pending' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={cancelLetterMut.isPending && cancelLetterMut.variables === req.id}
                        onClick={() => cancelLetterMut.mutate(req.id)}
                        data-testid="hr-my-letter-cancel"
                      >
                        {t('cancel')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

export function HrStage11cAdminQueues({
  signEnabled,
  entities,
  orgName,
  orgSlug,
}: {
  signEnabled: boolean;
  entities: readonly LegalEntity[];
  orgName?: string | null;
  orgSlug?: string | null;
}) {
  const t = useTranslations('hrEmployees.profileLettersQueue');
  const tMy = useTranslations('hrMy.profileLetters');
  const f = useFormat();

  const [profileStatusFilter, setProfileStatusFilter] = useState<HrProfileChangeStatus | ''>('pending');
  const [profileNotes, setProfileNotes] = useState<Record<string, string>>({});
  const [pendingStepUpDecision, setPendingStepUpDecision] = useState<{
    requestId: string;
    decision: 'approve' | 'reject';
    decisionNote?: string;
  } | null>(null);

  const [letterStatusFilter, setLetterStatusFilter] = useState<HrEmploymentLetterStatus | ''>('');
  const [letterNotes, setLetterNotes] = useState<Record<string, string>>({});
  const [letterActionError, setLetterActionError] = useState<string | null>(null);
  const [busyPdfLetterId, setBusyPdfLetterId] = useState<string | null>(null);
  const [busySignLetterId, setBusySignLetterId] = useState<string | null>(null);
  const [signDraftByLetterId, setSignDraftByLetterId] = useState<
    Record<string, { envelopeId: string; pdfFileId: string; signerAdded: boolean }>
  >({});

  const profileListQ = useQuery({
    ...orpc.hr.profileChanges.list.queryOptions({
      input: {
        limit: 100,
        ...(profileStatusFilter ? { status: profileStatusFilter } : {}),
      },
    }),
    ...ONCE,
  });

  const letterListQ = useQuery({
    ...orpc.hr.employmentLetters.list.queryOptions({
      input: {
        limit: 100,
        ...(letterStatusFilter ? { status: letterStatusFilter } : {}),
      },
    }),
    ...ONCE,
  });

  const decideProfileMut = useMutation({
    mutationFn: (vars: { requestId: string; decision: 'approve' | 'reject'; decisionNote?: string }) =>
      client.hr.profileChanges.decide(vars),
    onSuccess: () => {
      setPendingStepUpDecision(null);
      invalidateStage11cQueries();
    },
    onError: (err, vars) => {
      if (isStepUpRequired(err)) {
        setPendingStepUpDecision(vars);
      }
    },
  });

  const decideLetterMut = useMutation({
    mutationFn: (vars: { requestId: string; decision: 'approve' | 'reject' | 'issue'; decisionNote?: string }) =>
      client.hr.employmentLetters.decide(vars),
    onSuccess: invalidateStage11cQueries,
  });

  const profileRows: readonly HrProfileChangeView[] = profileListQ.data ?? [];
  const letterRows: readonly HrEmploymentLetterView[] = letterListQ.data ?? [];

  const handleDownloadAdminPdf = async (requestId: string) => {
    setLetterActionError(null);
    setBusyPdfLetterId(requestId);
    try {
      const pdf = await client.hr.employmentLetters.pdf({ requestId, includeSignTags: false });
      triggerPdfDownload(pdf.filename, pdf.pdfBase64);
    } catch (err) {
      setLetterActionError(errorMessage(err));
    } finally {
      setBusyPdfLetterId(null);
    }
  };

  const handleSendLetterToSign = async (row: HrEmploymentLetterView) => {
    setLetterActionError(null);
    setBusySignLetterId(row.id);
    try {
      const activeOrg = orgSlug || getCurrentOrg() || undefined;
      let draft = signDraftByLetterId[row.id];

      if (!draft) {
        const pdf = await client.hr.employmentLetters.pdf({ requestId: row.id, includeSignTags: true });
        const pdfBytes = decodeBase64Pdf(pdf.pdfBase64);
        const pdfBuffer = pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer;
        const safeFilename = pdf.filename.replace(/[^A-Za-z0-9_.-]+/g, '-');
        const uploaded = await uploadSignPdf(new File([pdfBuffer], safeFilename, { type: 'application/pdf' }), activeOrg);

        const created = await client.sign.envelope.create({
          title: pdf.title.slice(0, 300),
          sourceKind: 'hr_contract',
          sourceId: row.id,
          sourceFileId: uploaded.fileId,
          idempotencyKey: crypto.randomUUID(),
        });
        draft = { envelopeId: created.envelopeId, pdfFileId: uploaded.fileId, signerAdded: false };
        setSignDraftByLetterId((prev) => ({ ...prev, [row.id]: draft! }));
      }

      if (!draft.signerAdded) {
        const entity = entities.find((e) => e.id === row.legalEntityId);
        const signerName = (entity?.name ?? orgName ?? '').trim().slice(0, 200) || t('employerSignerDefaultName');
        await client.sign.signer.add({
          envelopeId: draft.envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: t('employerSignerRoleLabel'),
          name: signerName,
          deliveryMode: 'link',
          requireEmailOtp: false,
          idempotencyKey: crypto.randomUUID(),
        });
        draft = { ...draft, signerAdded: true };
        setSignDraftByLetterId((prev) => ({ ...prev, [row.id]: draft! }));
      }

      await client.hr.employmentLetters.attachEnvelope({
        requestId: row.id,
        signEnvelopeId: draft.envelopeId,
        pdfFileId: draft.pdfFileId,
      });
      setSignDraftByLetterId((prev) => {
        const next = { ...prev };
        delete next[row.id];
        return next;
      });
      invalidateStage11cQueries();
    } catch (err) {
      setLetterActionError(errorMessage(err));
    } finally {
      setBusySignLetterId(null);
    }
  };

  return (
    <div className="mt-6 space-y-6" data-testid="hr-employees-stage11c-queues">
      <Card className="block space-y-4 p-4" data-testid="hr-employees-profile-change-queue">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('profileQueueTitle')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">{t('profileQueueSubtitle')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-admin-profile-status-filter">{t('profileFilterLabel')}</Label>
            <NativeSelect
              id="hr-admin-profile-status-filter"
              className={PHONE_TARGET}
              value={profileStatusFilter}
              onChange={(ev) => setProfileStatusFilter(ev.target.value as HrProfileChangeStatus | '')}
              data-testid="hr-admin-profile-status-filter"
            >
              <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
              {HR_PROFILE_CHANGE_STATUSES.map((status) => (
                <NativeSelectOption key={status} value={status}>
                  {tMy(`profileStatuses.${status}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {pendingStepUpDecision && (
          <StepUpPrompt
            action={t('bankStepUpAction')}
            onVerified={() => decideProfileMut.mutate(pendingStepUpDecision)}
            onCancel={() => {
              setPendingStepUpDecision(null);
              decideProfileMut.reset();
            }}
          />
        )}
        {decideProfileMut.error && !isStepUpRequired(decideProfileMut.error) && (
          <ErrorText>{errorMessage(decideProfileMut.error)}</ErrorText>
        )}

        {profileListQ.isPending ? (
          <CardSkeleton />
        ) : profileListQ.error ? (
          <ErrorText>{errorMessage(profileListQ.error)}</ErrorText>
        ) : profileRows.length === 0 ? (
          <Empty title={t('profileQueueEmpty')} />
        ) : (
          <div className="space-y-3">
            {profileRows.map((row) => {
              const note = profileNotes[row.id] ?? '';
              return (
                <div
                  key={row.id}
                  className="space-y-2 rounded-md border p-3 text-xs"
                  data-testid="hr-admin-profile-change-row"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{row.employeeName}</span>
                      {row.departmentName && <span className="text-subtle-foreground">{row.departmentName}</span>}
                      <Badge variant="outline">{tMy(`kinds.${row.requestKind}`)}</Badge>
                      <Badge variant={PROFILE_CHANGE_BADGE[row.status]}>{tMy(`profileStatuses.${row.status}`)}</Badge>
                    </div>
                    <span className="text-subtle-foreground">{f.date(row.createdAt)}</span>
                  </div>
                  <p className="text-foreground">
                    {formatProposedChangeSummary(
                      row,
                      (k) => tMy(`kinds.${k}`),
                      (bank, masked) => tMy('maskedBankSummary', { bank, masked }),
                      (bank) => tMy('sealedBankSummary', { bank }),
                    )}
                  </p>
                  {row.reason && <p className="text-subtle-foreground">{row.reason}</p>}
                  {row.status === 'pending' && (
                    <div className="flex flex-wrap items-end gap-2 pt-1">
                      <div className="min-w-52 flex-1 space-y-1">
                        <Label htmlFor={`hr-admin-profile-note-${row.id}`}>{t('noteLabel')}</Label>
                        <Input
                          id={`hr-admin-profile-note-${row.id}`}
                          className={PHONE_TARGET}
                          maxLength={1000}
                          placeholder={t('notePlaceholder')}
                          value={note}
                          onChange={(ev) => setProfileNotes((prev) => ({ ...prev, [row.id]: ev.target.value }))}
                          data-testid="hr-admin-profile-note"
                        />
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={
                          decideProfileMut.isPending &&
                          decideProfileMut.variables?.requestId === row.id &&
                          decideProfileMut.variables?.decision === 'approve'
                        }
                        onClick={() =>
                          decideProfileMut.mutate({
                            requestId: row.id,
                            decision: 'approve',
                            ...(note.trim() ? { decisionNote: note.trim() } : {}),
                          })
                        }
                        data-testid="hr-admin-profile-approve"
                      >
                        {t('approve')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={
                          decideProfileMut.isPending &&
                          decideProfileMut.variables?.requestId === row.id &&
                          decideProfileMut.variables?.decision === 'reject'
                        }
                        onClick={() =>
                          decideProfileMut.mutate({
                            requestId: row.id,
                            decision: 'reject',
                            ...(note.trim() ? { decisionNote: note.trim() } : {}),
                          })
                        }
                        data-testid="hr-admin-profile-reject"
                      >
                        {t('reject')}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card className="block space-y-4 p-4" data-testid="hr-employees-letter-queue">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('letterQueueTitle')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">{t('letterQueueSubtitle')}</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-admin-letter-status-filter">{t('letterFilterLabel')}</Label>
            <NativeSelect
              id="hr-admin-letter-status-filter"
              className={PHONE_TARGET}
              value={letterStatusFilter}
              onChange={(ev) => setLetterStatusFilter(ev.target.value as HrEmploymentLetterStatus | '')}
              data-testid="hr-admin-letter-status-filter"
            >
              <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
              {HR_EMPLOYMENT_LETTER_STATUSES.map((status) => (
                <NativeSelectOption key={status} value={status}>
                  {tMy(`letterStatuses.${status}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {decideLetterMut.error && <ErrorText>{errorMessage(decideLetterMut.error)}</ErrorText>}
        {letterActionError && <ErrorText>{letterActionError}</ErrorText>}

        {letterListQ.isPending ? (
          <CardSkeleton />
        ) : letterListQ.error ? (
          <ErrorText>{errorMessage(letterListQ.error)}</ErrorText>
        ) : letterRows.length === 0 ? (
          <Empty title={t('letterQueueEmpty')} />
        ) : (
          <div className="space-y-3">
            {letterRows.map((row) => {
              const note = letterNotes[row.id] ?? '';
              const activeSlug = orgSlug || getCurrentOrg() || '';
              return (
                <div key={row.id} className="space-y-2 rounded-md border p-3 text-xs" data-testid="hr-admin-letter-row">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{row.employeeName}</span>
                      {row.jobTitle && <span className="text-subtle-foreground">{row.jobTitle}</span>}
                      <Badge variant="outline">{tMy(`letterKinds.${row.letterKind}`)}</Badge>
                      <Badge variant={LETTER_BADGE[row.status]}>{tMy(`letterStatuses.${row.status}`)}</Badge>
                      {row.includeSalary && <Badge variant="secondary">{tMy('salaryIncludedBadge')}</Badge>}
                    </div>
                    <span className="text-subtle-foreground">{f.date(row.createdAt)}</span>
                  </div>
                  {row.purpose && <p className="text-muted-foreground">{row.purpose}</p>}
                  {row.decisionNote && <p className="text-subtle-foreground">{row.decisionNote}</p>}

                  {row.status === 'pending' && (
                    <div className="flex flex-wrap items-end gap-2 pt-1">
                      <div className="min-w-52 flex-1 space-y-1">
                        <Label htmlFor={`hr-admin-letter-note-${row.id}`}>{t('noteLabel')}</Label>
                        <Input
                          id={`hr-admin-letter-note-${row.id}`}
                          className={PHONE_TARGET}
                          maxLength={1000}
                          placeholder={t('notePlaceholder')}
                          value={note}
                          onChange={(ev) => setLetterNotes((prev) => ({ ...prev, [row.id]: ev.target.value }))}
                          data-testid="hr-admin-letter-note"
                        />
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={
                          decideLetterMut.isPending &&
                          decideLetterMut.variables?.requestId === row.id &&
                          decideLetterMut.variables?.decision === 'approve'
                        }
                        onClick={() =>
                          decideLetterMut.mutate({
                            requestId: row.id,
                            decision: 'approve',
                            ...(note.trim() ? { decisionNote: note.trim() } : {}),
                          })
                        }
                        data-testid="hr-admin-letter-approve"
                      >
                        {t('approve')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={
                          decideLetterMut.isPending &&
                          decideLetterMut.variables?.requestId === row.id &&
                          decideLetterMut.variables?.decision === 'issue'
                        }
                        onClick={() =>
                          decideLetterMut.mutate({
                            requestId: row.id,
                            decision: 'issue',
                            ...(note.trim() ? { decisionNote: note.trim() } : {}),
                          })
                        }
                        data-testid="hr-admin-letter-issue"
                      >
                        {t('issue')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={
                          decideLetterMut.isPending &&
                          decideLetterMut.variables?.requestId === row.id &&
                          decideLetterMut.variables?.decision === 'reject'
                        }
                        onClick={() =>
                          decideLetterMut.mutate({
                            requestId: row.id,
                            decision: 'reject',
                            ...(note.trim() ? { decisionNote: note.trim() } : {}),
                          })
                        }
                        data-testid="hr-admin-letter-reject"
                      >
                        {t('reject')}
                      </Button>
                    </div>
                  )}

                  {(row.status === 'approved' || row.status === 'issued') && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {row.status === 'approved' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={
                            decideLetterMut.isPending &&
                            decideLetterMut.variables?.requestId === row.id &&
                            decideLetterMut.variables?.decision === 'issue'
                          }
                          onClick={() =>
                            decideLetterMut.mutate({
                              requestId: row.id,
                              decision: 'issue',
                            })
                          }
                          data-testid="hr-admin-letter-mark-issued"
                        >
                          {t('issue')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={busyPdfLetterId === row.id}
                        onClick={() => void handleDownloadAdminPdf(row.id)}
                        data-testid="hr-admin-letter-download-pdf"
                      >
                        {tMy('downloadPdf')}
                      </Button>
                      {signEnabled && !row.signEnvelopeId && (
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={busySignLetterId === row.id}
                          onClick={() => void handleSendLetterToSign(row)}
                          data-testid="hr-admin-letter-send-sign"
                        >
                          {t('sendToSign')}
                        </Button>
                      )}
                      {row.signEnvelopeId && activeSlug && (
                        <Link
                          to="/$slug/sign/envelopes/$id"
                          params={{ slug: activeSlug, id: row.signEnvelopeId }}
                          className="inline-flex min-h-11 items-center rounded-md border px-3 text-xs font-medium text-primary hover:bg-muted/40"
                          data-testid="hr-admin-letter-open-sign"
                        >
                          {t('openSignEnvelope')}
                        </Link>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
