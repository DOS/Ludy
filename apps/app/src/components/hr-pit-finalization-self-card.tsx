// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (S13-3, #6742): Employee self-service 08/UQ-QTT-TNCN single-income attestation
// and PDF download card on /hr/my.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

const AUTH_BADGE: Record<HrPitAuthorizationStatus, 'outline' | 'warning' | 'secondary' | 'success' | 'destructive'> = {
  not_requested: 'outline',
  pending_employee: 'warning',
  pending_sign: 'secondary',
  authorized: 'success',
  declined: 'destructive',
  not_applicable: 'outline',
};

const ELIGIBILITY_BADGE: Record<HrPitEligibilityStatus, 'success' | 'warning' | 'destructive' | 'outline'> = {
  eligible: 'success',
  unverified: 'warning',
  ineligible_mid_year: 'outline',
  ineligible_multi_income: 'destructive',
  ineligible_ended: 'outline',
  ineligible_flat_tax: 'outline',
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

export function HrSelfPitAuthorizationCard() {
  const t = useTranslations('hrMy.pitAuthorization');
  const td = useTranslations('hrDeclarations.pitFinalization');
  const f = useFormat();
  const currentYear = Number(vietnamToday().slice(0, 4));
  const [taxYear, setTaxYear] = useState<number>(currentYear);
  const [singleIncomeAttested, setSingleIncomeAttested] = useState<boolean>(true);
  const [employeeNote, setEmployeeNote] = useState('');
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);
  const [busyPdf, setBusyPdf] = useState(false);
  const [submittedNotice, setSubmittedNotice] = useState(false);

  const stateQ = useQuery({
    ...orpc.hr.self.pitAuthorization.get.queryOptions({ input: { taxYear } }),
    ...ONCE,
  });

  const existingItem = stateQ.data?.item ?? null;
  useEffect(() => {
    if (existingItem) {
      setSingleIncomeAttested(existingItem.singleIncomeAttested);
      setEmployeeNote(existingItem.employeeNote ?? '');
    } else if (stateQ.data) {
      setSingleIncomeAttested(true);
      setEmployeeNote('');
    }
  }, [existingItem, stateQ.data]);

  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.pitAuthorization.submit({
        taxYear,
        singleIncomeAttested,
        ...(employeeNote.trim() ? { employeeNote: employeeNote.trim() } : {}),
      }),
    onSuccess: () => {
      setSubmittedNotice(true);
      void queryClient.invalidateQueries({ queryKey: orpc.hr.self.pitAuthorization.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.hr.declarations.pitFinalization.list.key() });
      if (typeof orpc.hr?.self?.hub?.key === 'function') {
        void queryClient.invalidateQueries({ queryKey: orpc.hr.self.hub.key() });
      }
    },
  });

  const handleDownloadPdf = async (itemId: string) => {
    setPdfError(null);
    setPdfNotice(null);
    setBusyPdf(true);
    try {
      const pdf = await client.hr.self.pitAuthorization.pdf({ itemId, includeSignTags: false });
      triggerPdfDownload(pdf.filename, pdf.pdfBase64);
      setPdfNotice(pdf.filename);
    } catch (err) {
      setPdfError(errorMessage(err));
    } finally {
      setBusyPdf(false);
    }
  };

  const state = stateQ.data;
  const item = state?.item ?? null;
  const locked =
    item !== null &&
    item.authorizationStatus !== 'not_requested' &&
    item.authorizationStatus !== 'pending_employee';
  const yearChoices = state?.availableYears ?? [currentYear, currentYear - 1];

  const onSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    setSubmittedNotice(false);
    submitMut.mutate();
  };

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="hr-my-pit-authorization-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-my-pit-year">{t('yearLabel')}</Label>
          <NativeSelect
            id="hr-my-pit-year"
            className={PHONE_TARGET}
            value={String(taxYear)}
            onChange={(ev) => {
              setTaxYear(Number(ev.target.value));
              setSubmittedNotice(false);
              setPdfNotice(null);
            }}
            data-testid="hr-my-pit-year"
          >
            {yearChoices.map((y) => (
              <NativeSelectOption key={y} value={String(y)}>
                {y}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      {stateQ.isPending ? (
        <RowsSkeleton rows={2} />
      ) : stateQ.error ? (
        <ErrorText>{errorMessage(stateQ.error)}</ErrorText>
      ) : (
        <>
          {item && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={ELIGIBILITY_BADGE[item.eligibilityStatus]}>
                  {td(`eligibility.${item.eligibilityStatus}`)}
                </Badge>
                <Badge variant={AUTH_BADGE[item.authorizationStatus]} data-testid="hr-my-pit-auth-status">
                  {td(`authStatuses.${item.authorizationStatus}`)}
                </Badge>
                {item.certificate03Issued && (
                  <Badge variant="secondary" data-testid="hr-my-pit-cert03-badge">
                    {item.certificate03Ref
                      ? td('cert03IssuedWithRef', { ref: item.certificate03Ref })
                      : td('cert03IssuedBadge')}
                  </Badge>
                )}
                {item.attestedAt && (
                  <span className="text-xs text-subtle-foreground">
                    {td('attestedAt', { date: f.date(item.attestedAt.slice(0, 10)) })}
                  </span>
                )}
              </div>
              {!item.erased && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={busyPdf}
                  onClick={() => handleDownloadPdf(item.id)}
                  data-testid="hr-my-pit-download-pdf"
                >
                  {t('downloadPdf')}
                </Button>
              )}
            </div>
          )}

          <form onSubmit={onSubmit} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="hr-my-pit-attestation">{t('attestationLabel')}</Label>
              <NativeSelect
                id="hr-my-pit-attestation"
                className={PHONE_TARGET}
                disabled={locked}
                value={singleIncomeAttested ? 'single' : 'multi'}
                onChange={(ev) => setSingleIncomeAttested(ev.target.value === 'single')}
                data-testid="hr-my-pit-attestation"
              >
                <NativeSelectOption value="single">{t('attestationSingle')}</NativeSelectOption>
                <NativeSelectOption value="multi">{t('attestationMulti')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-my-pit-note">{t('noteLabel')}</Label>
              <Input
                id="hr-my-pit-note"
                className="max-md:min-h-11"
                disabled={locked}
                maxLength={1000}
                placeholder={t('notePlaceholder')}
                value={employeeNote}
                onChange={(ev) => setEmployeeNote(ev.target.value)}
                data-testid="hr-my-pit-note"
              />
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                className={PHONE_TARGET}
                disabled={locked}
                loading={submitMut.isPending}
                data-testid="hr-my-pit-submit"
              >
                {t('submit')}
              </Button>
              {locked && (
                <span className="text-xs text-muted-foreground" data-testid="hr-my-pit-locked-hint">
                  {t('lockedHint')}
                </span>
              )}
              {submittedNotice && (
                <span className="text-xs text-foreground" data-testid="hr-my-pit-submitted-notice">
                  {t('submittedNotice')}
                </span>
              )}
            </div>
            {submitMut.error && <ErrorText>{errorMessage(submitMut.error)}</ErrorText>}
            {pdfError && <ErrorText>{pdfError}</ErrorText>}
            {pdfNotice && (
              <div data-testid="hr-my-pit-pdf-notice">
                <Notice>{td('pdfDownloaded', { filename: pdfNotice })}</Notice>
              </div>
            )}
          </form>
        </>
      )}
    </Card>
  );
}
