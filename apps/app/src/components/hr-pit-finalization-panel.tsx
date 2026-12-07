// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (S13-3, #6742): Annual PIT finalization checklist, 08/UQ-QTT-TNCN PDF & Ludy Sign handoff,
// 03/TNCN certificate issuance tracking, and Ly pseudonymized readiness summary on /hr/declarations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_PIT_AUTHORIZATION_STATUSES,
  vietnamToday,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrPitFinalizationItemView,
  type HrPitFinalizationSummaryResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Empty, ErrorText, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { uploadSignPdf } from '../lib/sign-api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

const ELIGIBILITY_BADGE: Record<HrPitEligibilityStatus, 'success' | 'warning' | 'destructive' | 'outline'> = {
  eligible: 'success',
  unverified: 'warning',
  ineligible_mid_year: 'outline',
  ineligible_multi_income: 'destructive',
  ineligible_ended: 'outline',
  ineligible_flat_tax: 'outline',
};

const AUTH_BADGE: Record<HrPitAuthorizationStatus, 'outline' | 'warning' | 'secondary' | 'success' | 'destructive'> = {
  not_requested: 'outline',
  pending_employee: 'warning',
  pending_sign: 'secondary',
  authorized: 'success',
  declined: 'destructive',
  not_applicable: 'outline',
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

function invalidatePitQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.hr.declarations.pitFinalization.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.self.pitAuthorization.get.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.employees.list.key() });
}

interface SignDraft {
  envelopeId: string;
  pdfFileId: string;
  employeeEmail: string | null;
  employeeSignerAdded: boolean;
  employerSignerAdded: boolean;
}

export function HrPitFinalizationPanel({
  orgSlug,
  initialYear,
}: {
  orgSlug: string;
  initialYear?: number;
}) {
  const t = useTranslations('hrDeclarations.pitFinalization');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const currentYear = Number(vietnamToday().slice(0, 4));
  const [taxYear, setTaxYear] = useState<number>(initialYear && initialYear >= 2020 ? initialYear : currentYear);
  const [statusFilter, setStatusFilter] = useState<HrPitAuthorizationStatus | ''>('');
  const [certRefById, setCertRefById] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);
  const [busyPdfItemId, setBusyPdfItemId] = useState<string | null>(null);
  const [busySignItemId, setBusySignItemId] = useState<string | null>(null);
  const [signDraftByItemId, setSignDraftByItemId] = useState<Record<string, SignDraft>>({});
  const [lySummary, setLySummary] = useState<HrPitFinalizationSummaryResult | null>(null);

  const activeOrg = orgSlug || getCurrentOrg() || undefined;
  const rpc = activeOrg ? clientForOrg(activeOrg) : client;

  const listQ = useQuery({
    ...orpc.hr.declarations.pitFinalization.list.queryOptions({
      input: {
        taxYear,
        ...(statusFilter ? { authorizationStatus: statusFilter } : {}),
        limit: 200,
      },
    }),
    ...ONCE,
  });

  const entitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    ...ONCE,
  });

  const syncMut = useMutation({
    mutationFn: () => rpc.hr.declarations.pitFinalization.sync({ taxYear }),
    onSuccess: (_data, vars) => {
      setActionError(null);
      setLySummary(null);
      if (vars.certificate03Issued === false) {
        setCertRefById((prev) => ({ ...prev, [vars.itemId]: '' }));
      }
      invalidatePitQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const syncSignMut = useMutation({
    mutationFn: () => rpc.hr.declarations.pitFinalization.syncSign({ taxYear }),
    onSuccess: (_data, vars) => {
      setActionError(null);
      setLySummary(null);
      if (vars.certificate03Issued === false) {
        setCertRefById((prev) => ({ ...prev, [vars.itemId]: '' }));
      }
      invalidatePitQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const updateMut = useMutation({
    mutationFn: (vars: {
      itemId: string;
      authorizationStatus?: HrPitAuthorizationStatus;
      certificate03Issued?: boolean;
      certificate03Ref?: string | null;
    }) => rpc.hr.declarations.pitFinalization.update(vars),
    onSuccess: (_data, vars) => {
      setActionError(null);
      setLySummary(null);
      if (vars.certificate03Issued === false) {
        setCertRefById((prev) => ({ ...prev, [vars.itemId]: '' }));
      }
      invalidatePitQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const lyMut = useMutation({
    mutationFn: () =>
      rpc.hr.declarations.pitFinalization.summary({
        taxYear,
        language: lang,
      }),
    onSuccess: (res) => {
      setActionError(null);
      setLySummary(res);
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const handleDownloadPdf = async (itemId: string) => {
    setActionError(null);
    setPdfNotice(null);
    setBusyPdfItemId(itemId);
    try {
      const pdf = await rpc.hr.declarations.pitFinalization.pdf({
        itemId,
        includeSignTags: false,
      });
      triggerPdfDownload(pdf.filename, pdf.pdfBase64);
      setPdfNotice(pdf.filename);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusyPdfItemId(null);
    }
  };

  const handleSendToSign = async (item: HrPitFinalizationItemView) => {
    setActionError(null);
    setBusySignItemId(item.id);
    try {
      let draft = signDraftByItemId[item.id];
      if (!draft) {
        const pdf = await rpc.hr.declarations.pitFinalization.pdf({
          itemId: item.id,
          includeSignTags: true,
        });
        const pdfBytes = decodeBase64Pdf(pdf.pdfBase64);
        const pdfBuffer = pdfBytes.buffer.slice(
          pdfBytes.byteOffset,
          pdfBytes.byteOffset + pdfBytes.byteLength,
        ) as ArrayBuffer;
        const safeFilename = pdf.filename.replace(/[^A-Za-z0-9_.-]+/g, '-');
        const uploaded = await uploadSignPdf(
          new File([pdfBuffer], safeFilename, { type: 'application/pdf' }),
          activeOrg ?? null,
        );

        const created = await rpc.sign.envelope.create({
          title: pdf.title.slice(0, 300),
          sourceKind: 'hr_contract',
          sourceId: item.id,
          sourceFileId: uploaded.fileId,
          idempotencyKey: crypto.randomUUID(),
        });
        draft = {
          envelopeId: created.envelopeId,
          pdfFileId: uploaded.fileId,
          employeeEmail: pdf.employeeEmail,
          employeeSignerAdded: false,
          employerSignerAdded: false,
        };
        setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
      }

      if (!draft.employeeSignerAdded) {
        await rpc.sign.signer.add({
          envelopeId: draft.envelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          roleLabel: t('employeeSignerRoleLabel'),
          name: item.employeeName.slice(0, 200),
          ...(draft.employeeEmail ? { email: draft.employeeEmail } : {}),
          deliveryMode: draft.employeeEmail ? 'email' : 'link',
          requireEmailOtp: false,
          idempotencyKey: crypto.randomUUID(),
        });
        draft = { ...draft, employeeSignerAdded: true };
        setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
      }

      if (!draft.employerSignerAdded) {
        const entities = entitiesQ.data ?? [];
        const entity = entities.find((e) => e.id === item.legalEntityId);
        const employerName = (entity?.name ?? '').trim().slice(0, 200) || t('employerSignerDefaultName');
        await rpc.sign.signer.add({
          envelopeId: draft.envelopeId,
          routingOrder: 2,
          signerRole: 'signer',
          roleLabel: t('employerSignerRoleLabel'),
          name: employerName,
          deliveryMode: 'link',
          requireEmailOtp: false,
          idempotencyKey: crypto.randomUUID(),
        });
        draft = { ...draft, employerSignerAdded: true };
        setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
      }

      await rpc.hr.declarations.pitFinalization.attachEnvelope({
        itemId: item.id,
        signEnvelopeId: draft.envelopeId,
        pdfFileId: draft.pdfFileId,
      });

      setSignDraftByItemId((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setLySummary(null);
      invalidatePitQueries();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusySignItemId(null);
    }
  };

  const data = listQ.data;
  const items = data?.items ?? [];
  const counts = data?.counts;
  const signEnabled = data?.signEnabled ?? false;
  const yearChoices = [currentYear + 1, currentYear, currentYear - 1, currentYear - 2];

  return (
    <Card className="mt-6 block space-y-4 p-4 print:hidden" data-testid="hr-pit-finalization-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="hr-pit-year">{t('yearLabel')}</Label>
            <NativeSelect
              id="hr-pit-year"
              className={PHONE_TARGET}
              value={String(taxYear)}
              onChange={(ev) => {
                setTaxYear(Number(ev.target.value));
                setLySummary(null);
              }}
              data-testid="hr-pit-year"
            >
              {yearChoices.map((y) => (
                <NativeSelectOption key={y} value={String(y)}>
                  {y}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="hr-pit-status-filter">{t('statusFilterLabel')}</Label>
            <NativeSelect
              id="hr-pit-status-filter"
              className={PHONE_TARGET}
              value={statusFilter}
              onChange={(ev) => setStatusFilter(ev.target.value as HrPitAuthorizationStatus | '')}
              data-testid="hr-pit-status-filter"
            >
              <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
              {HR_PIT_AUTHORIZATION_STATUSES.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {t(`authStatuses.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={syncMut.isPending}
            onClick={() => syncMut.mutate()}
            data-testid="hr-pit-sync"
          >
            {t('syncChecklist')}
          </Button>
          {signEnabled && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={syncSignMut.isPending}
              onClick={() => syncSignMut.mutate()}
              data-testid="hr-pit-sync-sign"
            >
              {t('syncSign')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={lyMut.isPending}
            onClick={() => lyMut.mutate()}
            data-testid="hr-pit-ly-summary-btn"
          >
            {t('lySummaryBtn')}
          </Button>
        </div>
      </div>

      {counts && (
        <div className="flex flex-wrap gap-2 text-xs" data-testid="hr-pit-counts">
          <Badge variant="outline">{t('countBadges.total', { count: String(counts.total) })}</Badge>
          <Badge variant="success">{t('countBadges.authorized', { count: String(counts.authorized) })}</Badge>
          <Badge variant="warning">{t('countBadges.pendingEmployee', { count: String(counts.pendingEmployee) })}</Badge>
          <Badge variant="secondary">{t('countBadges.pendingSign', { count: String(counts.pendingSign) })}</Badge>
          <Badge variant="outline">{t('countBadges.ineligible', { count: String(counts.ineligible) })}</Badge>
          <Badge variant="outline">{t('countBadges.cert03', { count: String(counts.certificate03Issued) })}</Badge>
        </div>
      )}

      {!signEnabled && counts && counts.total > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="hr-pit-sign-off-hint">
          {t('signOffHint')}
        </p>
      )}

      {actionError && <ErrorText>{actionError}</ErrorText>}
      {pdfNotice && (
        <div data-testid="hr-pit-pdf-notice">
          <Notice>{t('pdfDownloaded', { filename: pdfNotice })}</Notice>
        </div>
      )}
      {listQ.error && <ErrorText>{errorMessage(listQ.error)}</ErrorText>}

      {lySummary && (
        <div
          className="space-y-2 rounded-md border bg-muted/40 p-3 text-sm"
          data-testid="hr-pit-ly-summary-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {t('lySummaryTitle', { year: String(lySummary.taxYear) })}
            </span>
            <Badge variant="outline">{t(`lyAiStatus.${lySummary.status}`)}</Badge>
          </div>
          <p className="text-sm text-foreground">{lySummary.summary}</p>
          {lySummary.highlights.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {lySummary.highlights.map((h, i) => (
                <li key={`${i}-${h}`}>{h}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {listQ.isPending ? (
        <RowsSkeleton rows={3} />
      ) : items.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <ul className="divide-y rounded-md border">
          {items.map((item) => {
            const certRefDraft = certRefById[item.id] ?? item.certificate03Ref ?? '';
            const canSendToSign =
              signEnabled &&
              !item.erased &&
              item.signEnvelopeId === null &&
              item.authorizationStatus !== 'authorized' &&
              item.authorizationStatus !== 'not_applicable';
            const canManualConfirm =
              !item.erased &&
              item.authorizationStatus !== 'authorized' &&
              item.authorizationStatus !== 'not_applicable';
            return (
              <li
                key={item.id}
                className="space-y-2 p-3 text-sm"
                data-testid="hr-pit-finalization-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{item.employeeName}</span>
                    {item.departmentName && <Badge variant="outline">{item.departmentName}</Badge>}
                    <Badge variant={ELIGIBILITY_BADGE[item.eligibilityStatus]}>
                      {t(`eligibility.${item.eligibilityStatus}`)}
                    </Badge>
                    <Badge variant={AUTH_BADGE[item.authorizationStatus]} data-testid="hr-pit-row-auth-status">
                      {t(`authStatuses.${item.authorizationStatus}`)}
                    </Badge>
                    {item.certificate03Issued && (
                      <Badge variant="secondary" data-testid="hr-pit-row-cert03-badge">
                        {item.certificate03Ref
                          ? t('cert03IssuedWithRef', { ref: item.certificate03Ref })
                          : t('cert03IssuedBadge')}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {!item.erased && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={busyPdfItemId === item.id}
                        onClick={() => handleDownloadPdf(item.id)}
                        data-testid="hr-pit-download-pdf"
                      >
                        {t('downloadPdf')}
                      </Button>
                    )}
                    {canSendToSign && (
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={busySignItemId === item.id}
                        onClick={() => handleSendToSign(item)}
                        data-testid="hr-pit-send-sign"
                      >
                        {t('sendToSign')}
                      </Button>
                    )}
                    {item.signEnvelopeId && activeOrg && (
                      <Link
                        to="/o/$slug/sign/envelopes/$id"
                        params={{ slug: activeOrg, id: item.signEnvelopeId }}
                        className={`text-xs font-medium text-primary underline ${PHONE_TARGET}`}
                        data-testid="hr-pit-open-envelope"
                      >
                        {t('openEnvelope')}
                      </Link>
                    )}
                    {canManualConfirm && (
                      <Button
                        type="button"
                        size="sm"
                        variant={signEnabled ? 'outline' : 'default'}
                        className={PHONE_TARGET}
                        loading={
                          updateMut.isPending &&
                          updateMut.variables?.itemId === item.id &&
                          updateMut.variables?.authorizationStatus === 'authorized'
                        }
                        onClick={() =>
                          updateMut.mutate({
                            itemId: item.id,
                            authorizationStatus: 'authorized',
                          })
                        }
                        data-testid="hr-pit-confirm-authorized"
                      >
                        {t('confirmAuthorized')}
                      </Button>
                    )}
                    {!item.erased &&
                      item.authorizationStatus !== 'declined' &&
                      item.authorizationStatus !== 'not_applicable' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={
                            updateMut.isPending &&
                            updateMut.variables?.itemId === item.id &&
                            updateMut.variables?.authorizationStatus === 'declined'
                          }
                          onClick={() =>
                            updateMut.mutate({
                              itemId: item.id,
                              authorizationStatus: 'declined',
                            })
                          }
                          data-testid="hr-pit-mark-declined"
                        >
                          {t('markDeclined')}
                        </Button>
                      )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-subtle-foreground">
                  <span>
                    {item.singleIncomeAttested ? t('attestedSingleYes') : t('attestedSingleNo')}
                  </span>
                  {item.attestedAt && (
                    <span>{t('attestedAt', { date: f.date(item.attestedAt.slice(0, 10)) })}</span>
                  )}
                  {item.employeeNote && <span>{t('employeeNote', { note: item.employeeNote })}</span>}
                </div>
                {!item.erased && item.authorizationStatus !== 'authorized' && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Input
                      className="max-w-xs max-md:min-h-11"
                      placeholder={t('cert03RefPlaceholder')}
                      aria-label={t('cert03RefLabel')}
                      value={certRefDraft}
                      onChange={(ev) => setCertRefById((prev) => ({ ...prev, [item.id]: ev.target.value }))}
                      data-testid="hr-pit-cert03-ref-input"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={
                        updateMut.isPending &&
                        updateMut.variables?.itemId === item.id &&
                        updateMut.variables?.certificate03Issued !== undefined
                      }
                      onClick={() => {
                        const nextIssued = !item.certificate03Issued;
                        updateMut.mutate({
                          itemId: item.id,
                          certificate03Issued: nextIssued,
                          certificate03Ref: nextIssued ? certRefDraft.trim() || null : null,
                        });
                      }}
                      data-testid="hr-pit-toggle-cert03"
                    >
                      {item.certificate03Issued ? t('clearCert03') : t('issueCert03')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
