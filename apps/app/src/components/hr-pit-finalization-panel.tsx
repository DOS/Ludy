// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (S13-3, #6742): Annual PIT finalization checklist, 08/UQ-QTT-TNCN PDF & Ludy Sign handoff,
// 03/TNCN certificate issuance tracking, and Ly pseudonymized readiness summary on /hr/declarations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { startTransition, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_PIT_AUTHORIZATION_STATUSES,
  vietnamToday,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrPitFinalizationItemView,
  type HrPitFinalizationListResult,
  type HrPitFinalizationSummaryResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { applyOptimisticQueueRow, useMountedRef } from './hr/hr-optimistic-queue.ts';
import { QueueCardsSkeleton } from './hr/hr-skeletons.tsx';
import { Empty, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { uploadSignPdf } from '../lib/sign-api.ts';
import { toast } from '../lib/toast.ts';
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

export interface PitFinalizationUpdateVars {
  itemId: string;
  authorizationStatus?: HrPitAuthorizationStatus;
  certificate03Issued?: boolean;
  certificate03Ref?: string | null;
}

function adjustPitAuthCounts(
  counts: HrPitFinalizationListResult['counts'],
  fromStatus: HrPitAuthorizationStatus,
  toStatus: HrPitAuthorizationStatus,
): HrPitFinalizationListResult['counts'] {
  if (fromStatus === toStatus) return counts;
  const next = { ...counts };
  if (fromStatus === 'authorized') next.authorized = Math.max(0, next.authorized - 1);
  else if (fromStatus === 'pending_employee') next.pendingEmployee = Math.max(0, next.pendingEmployee - 1);
  else if (fromStatus === 'pending_sign') next.pendingSign = Math.max(0, next.pendingSign - 1);
  else if (fromStatus === 'not_requested') next.notRequested = Math.max(0, next.notRequested - 1);
  else next.declinedOrNotApplicable = Math.max(0, next.declinedOrNotApplicable - 1);

  if (toStatus === 'authorized') next.authorized += 1;
  else if (toStatus === 'pending_employee') next.pendingEmployee += 1;
  else if (toStatus === 'pending_sign') next.pendingSign += 1;
  else if (toStatus === 'not_requested') next.notRequested += 1;
  else next.declinedOrNotApplicable += 1;
  return next;
}

/** Applies an optimistic authorization or 03/TNCN certificate update to the cached checklist & counts. */
export function applyOptimisticPitUpdate(
  data: HrPitFinalizationListResult,
  vars: PitFinalizationUpdateVars,
  statusFilter: HrPitAuthorizationStatus | '',
): HrPitFinalizationListResult {
  const prevItem = data.items.find((row) => row.id === vars.itemId);
  if (!prevItem) return data;

  let nextItems = data.items;
  let nextCounts = { ...data.counts };

  if (vars.authorizationStatus !== undefined) {
    const nextAuth = vars.authorizationStatus;
    nextCounts = adjustPitAuthCounts(nextCounts, prevItem.authorizationStatus, nextAuth);
    nextItems = applyOptimisticQueueRow(
      nextItems,
      vars.itemId,
      statusFilter,
      nextAuth,
      (row) => ({ ...row, authorizationStatus: nextAuth }),
    );
  }

  if (vars.certificate03Issued !== undefined) {
    const nextIssued = vars.certificate03Issued;
    if (prevItem.certificate03Issued !== nextIssued) {
      nextCounts.certificate03Issued = Math.max(0, nextCounts.certificate03Issued + (nextIssued ? 1 : -1));
    }
    nextItems = applyOptimisticQueueRow(
      nextItems,
      vars.itemId,
      '',
      '',
      (row) => ({
        ...row,
        certificate03Issued: nextIssued,
        certificate03Ref: nextIssued ? (vars.certificate03Ref ?? null) : null,
      }),
    );
  }

  return { ...data, items: nextItems, counts: nextCounts };
}

/** Rolls back only the failed PIT row update & count delta, preserving concurrent updates to sibling rows. */
export function rollbackOptimisticPitUpdate(
  data: HrPitFinalizationListResult,
  previousItem: HrPitFinalizationItemView,
  previousIndex: number,
  statusFilter: HrPitAuthorizationStatus | '',
  vars: PitFinalizationUpdateVars,
): HrPitFinalizationListResult {
  let nextCounts = { ...data.counts };
  if (vars.authorizationStatus !== undefined) {
    nextCounts = adjustPitAuthCounts(nextCounts, vars.authorizationStatus, previousItem.authorizationStatus);
  }
  if (vars.certificate03Issued !== undefined && previousItem.certificate03Issued !== vars.certificate03Issued) {
    nextCounts.certificate03Issued = Math.max(
      0,
      nextCounts.certificate03Issued + (previousItem.certificate03Issued ? 1 : -1),
    );
  }

  const present = data.items.some((row) => row.id === previousItem.id);
  const shouldKeepVisible = statusFilter === '' || statusFilter === previousItem.authorizationStatus;
  let nextItems = data.items;
  if (present) {
    nextItems = applyOptimisticQueueRow(
      data.items,
      previousItem.id,
      statusFilter,
      previousItem.authorizationStatus,
      () => previousItem,
    );
  } else if (shouldKeepVisible) {
    const insertAt = Math.min(Math.max(0, previousIndex), data.items.length);
    nextItems = [...data.items.slice(0, insertAt), previousItem, ...data.items.slice(insertAt)];
  }
  return { ...data, items: nextItems, counts: nextCounts };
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
  const mountedRef = useMountedRef();
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;
  const inFlightUpdateRef = useRef(0);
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

  const listQueryOptions = orpc.hr.declarations.pitFinalization.list.queryOptions({
    input: {
      taxYear,
      ...(statusFilter ? { authorizationStatus: statusFilter } : {}),
      limit: 200,
    },
  });

  const listQ = useQuery({
    ...listQueryOptions,
    ...ONCE,
  });

  const entitiesQ = useQuery({
    ...orpc.legalEntities.list.queryOptions(),
    ...ONCE,
  });

  const syncMut = useMutation({
    mutationFn: () => rpc.hr.declarations.pitFinalization.sync({ taxYear }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      startedOrgSlug: orgSlugRef.current,
    }),
    onSuccess: (res, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setActionError(null);
        setLySummary(null);
      }
      toast(t('toast.synced', { created: String(res.createdCount), total: String(res.totalCount) }));
      invalidatePitQueries();
    },
    onError: (err, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      const msg = errorMessage(err);
      if (mountedRef.current) setActionError(msg);
      toast(msg, 'error');
    },
  });

  const syncSignMut = useMutation({
    mutationFn: () => rpc.hr.declarations.pitFinalization.syncSign({ taxYear }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      startedOrgSlug: orgSlugRef.current,
    }),
    onSuccess: (res, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setActionError(null);
        setLySummary(null);
      }
      toast(t('toast.signSynced', { checked: String(res.checkedCount), authorized: String(res.authorizedCount) }));
      invalidatePitQueries();
    },
    onError: (err, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      const msg = errorMessage(err);
      if (mountedRef.current) setActionError(msg);
      toast(msg, 'error');
    },
  });

  const updateMut = useMutation({
    mutationFn: (vars: PitFinalizationUpdateVars) => rpc.hr.declarations.pitFinalization.update(vars),
    onMutate: async (vars) => {
      inFlightUpdateRef.current += 1;
      const startedOrg = getCurrentOrg();
      const startedOrgSlug = orgSlugRef.current;
      const statusFilterSnapshot = statusFilter;
      const hadPreviousCertRef = Object.hasOwn(certRefById, vars.itemId);
      const previousCertRef = certRefById[vars.itemId];
      setActionError(null);
      if (vars.certificate03Issued === false) {
        setCertRefById((prev) => ({ ...prev, [vars.itemId]: '' }));
      }
      if (typeof queryClient?.cancelQueries === 'function') {
        await queryClient.cancelQueries({ queryKey: orpc.hr.declarations.pitFinalization.list.key() });
      }
      if (getCurrentOrg() !== startedOrg || orgSlugRef.current !== startedOrgSlug) {
        return {
          startedOrg,
          startedOrgSlug,
          statusFilterSnapshot,
          queryKey: listQueryOptions.queryKey,
          previousItem: undefined as HrPitFinalizationItemView | undefined,
          previousIndex: -1,
          itemId: vars.itemId,
          hadPreviousCertRef: false,
          previousCertRef: undefined as string | undefined,
        };
      }
      const snapshot = queryClient?.getQueryData?.<HrPitFinalizationListResult>(listQueryOptions.queryKey);
      const previousIndex = snapshot ? snapshot.items.findIndex((row) => row.id === vars.itemId) : -1;
      const previousItem = previousIndex >= 0 ? snapshot?.items[previousIndex] : undefined;
      if (snapshot && typeof queryClient?.setQueryData === 'function') {
        queryClient.setQueryData<HrPitFinalizationListResult>(listQueryOptions.queryKey, (current) =>
          current ? applyOptimisticPitUpdate(current, vars, statusFilterSnapshot) : current,
        );
      }
      return {
        startedOrg,
        startedOrgSlug,
        statusFilterSnapshot,
        queryKey: listQueryOptions.queryKey,
        previousItem,
        previousIndex,
        itemId: vars.itemId,
        hadPreviousCertRef,
        previousCertRef,
      };
    },
    onSuccess: (_data, vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setActionError(null);
        setLySummary(null);
        if (vars.certificate03Issued === false) {
          setCertRefById((prev) => ({ ...prev, [vars.itemId]: '' }));
        }
      }
      toast(
        vars.authorizationStatus === 'authorized'
          ? t('toast.authorized')
          : vars.authorizationStatus === 'declined'
            ? t('toast.declined')
            : vars.certificate03Issued
              ? t('toast.cert03Issued')
              : t('toast.cert03Cleared'),
      );
    },
    onError: (err, vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (sameOrg && context?.previousItem && typeof queryClient?.setQueryData === 'function') {
        const prevItem = context.previousItem;
        queryClient.setQueryData<HrPitFinalizationListResult>(context.queryKey, (current) =>
          current
            ? rollbackOptimisticPitUpdate(
                current,
                prevItem,
                context.previousIndex,
                context.statusFilterSnapshot,
                vars,
              )
            : current,
        );
      }
      if (mountedRef.current && sameOrg && vars.certificate03Issued === false) {
        setCertRefById((prev) => {
          if (context?.hadPreviousCertRef && context.previousCertRef !== undefined) {
            return { ...prev, [context.itemId]: context.previousCertRef };
          }
          const next = { ...prev };
          delete next[vars.itemId];
          return next;
        });
      }
      if (sameOrg) {
        const msg = errorMessage(err);
        if (mountedRef.current) setActionError(msg);
        toast(t('toast.rollbackFailed', { message: msg }), 'error');
      }
    },
    onSettled: (_data, _err, _vars, context) => {
      inFlightUpdateRef.current = Math.max(0, inFlightUpdateRef.current - 1);
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg || inFlightUpdateRef.current > 0) return;
      invalidatePitQueries();
    },
  });

  const lyMut = useMutation({
    mutationFn: () =>
      rpc.hr.declarations.pitFinalization.summary({
        taxYear,
        language: lang,
      }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      startedOrgSlug: orgSlugRef.current,
    }),
    onSuccess: (res, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setActionError(null);
        setLySummary(res);
      }
      toast(t('toast.lyReady'));
    },
    onError: (err, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      const msg = errorMessage(err);
      if (mountedRef.current) setActionError(msg);
      toast(msg, 'error');
    },
  });

  const handleDownloadPdf = async (itemId: string) => {
    const startedOrg = getCurrentOrg();
    const startedOrgSlug = orgSlugRef.current;
    setActionError(null);
    setPdfNotice(null);
    setBusyPdfItemId(itemId);
    try {
      const pdf = await rpc.hr.declarations.pitFinalization.pdf({
        itemId,
        includeSignTags: false,
      });
      if (getCurrentOrg() !== startedOrg || orgSlugRef.current !== startedOrgSlug) return;
      triggerPdfDownload(pdf.filename, pdf.pdfBase64);
      if (mountedRef.current) setPdfNotice(pdf.filename);
      toast(t('pdfDownloaded', { filename: pdf.filename }));
    } catch (err) {
      if (getCurrentOrg() === startedOrg && orgSlugRef.current === startedOrgSlug) {
        const msg = errorMessage(err);
        if (mountedRef.current) setActionError(msg);
        toast(msg, 'error');
      }
    } finally {
      if (mountedRef.current) setBusyPdfItemId(null);
    }
  };

  const handleSendToSign = async (item: HrPitFinalizationItemView) => {
    const startedOrg = getCurrentOrg();
    const startedOrgSlug = orgSlugRef.current;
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
        if (mountedRef.current && getCurrentOrg() === startedOrg && orgSlugRef.current === startedOrgSlug) {
          setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
        }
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
        if (mountedRef.current && getCurrentOrg() === startedOrg && orgSlugRef.current === startedOrgSlug) {
          setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
        }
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
        if (mountedRef.current && getCurrentOrg() === startedOrg && orgSlugRef.current === startedOrgSlug) {
          setSignDraftByItemId((prev) => ({ ...prev, [item.id]: draft! }));
        }
      }

      await rpc.hr.declarations.pitFinalization.attachEnvelope({
        itemId: item.id,
        signEnvelopeId: draft.envelopeId,
        pdfFileId: draft.pdfFileId,
      });

      if (getCurrentOrg() !== startedOrg || orgSlugRef.current !== startedOrgSlug) return;
      if (mountedRef.current) {
        setSignDraftByItemId((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        setLySummary(null);
      }
      toast(t('toast.sentToSign'));
      invalidatePitQueries();
    } catch (err) {
      if (getCurrentOrg() === startedOrg && orgSlugRef.current === startedOrgSlug) {
        const msg = errorMessage(err);
        if (mountedRef.current) setActionError(msg);
        toast(msg, 'error');
      }
    } finally {
      if (mountedRef.current) setBusySignItemId(null);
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
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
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
              onChange={(ev) => {
                const next = ev.target.value as HrPitAuthorizationStatus | '';
                startTransition(() => setStatusFilter(next));
              }}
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
          className="space-y-2 rounded-md bg-muted/30 p-3 text-sm"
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
        <QueueCardsSkeleton rows={3} testId="hr-pit-finalization-skeleton" />
      ) : items.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-md bg-muted/30">
          {items.map((item) => {
            const rowUpdating = updateMut.isPending && updateMut.variables?.itemId === item.id;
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
                        to="/$slug/sign/envelopes/$id"
                        params={{ slug: activeOrg, id: item.signEnvelopeId }}
                        className="inline-flex items-center max-md:min-h-11 max-md:min-w-11 text-xs font-medium text-primary underline"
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
                        loading={rowUpdating && updateMut.variables?.authorizationStatus === 'authorized'}
                        disabled={rowUpdating}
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
                          loading={rowUpdating && updateMut.variables?.authorizationStatus === 'declined'}
                          disabled={rowUpdating}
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
                <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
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
                      loading={rowUpdating && updateMut.variables?.certificate03Issued !== undefined}
                      disabled={rowUpdating}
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
