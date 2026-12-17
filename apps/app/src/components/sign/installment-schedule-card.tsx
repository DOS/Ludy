// SPDX-License-Identifier: AGPL-3.0-only
// Envelope detail multi-installment payment schedule card + read-only public ceremony summary (#7840, Slice 30).
// Hidden on hr_contract and meeting_minutes envelopes. Core presets and manual editing work with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { isSafeHttpsUrl, type PaymentCollectionIntentView } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { chooseEntity, useKeptEntity } from '../../lib/legal-entity-choice.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import {
  signApi,
  type SignEnvelopeInstallmentRecordContract,
  type SignInstallmentDraftItemInput,
  type SignInstallmentPreset,
  type SignPublicInstallmentBank,
  type SignPublicInstallmentItem,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  buildCombinedInstallmentsEInvoiceDraftSaveInput,
  buildInstallmentEInvoiceDraftSaveInput,
  isSignInstallmentPreset,
  normalizePositiveWholeVnd,
  sumInstallmentsDecimal,
} from '../../lib/sign-installment-invoice.ts';
import { toast } from '../../lib/toast.ts';
import { InstallmentRemindDialog } from './installment-remind-dialog.tsx';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

const WHOLE_VND_RE = /^[0-9]+$/;

function safeInstalledModules(): string[] {
  try {
    return installedModules();
  } catch {
    return [];
  }
}

export interface InstallmentScheduleCardProps {
  slug: string;
  envelopeId: string;
  envelopeTitle?: string | null | undefined;
  envelopeStatus: string;
  sourceKind: string;
  sourceId?: string | null | undefined;
  canEdit: boolean;
  initialTotalAmount?: string | null | undefined;
  initialPreset?: SignInstallmentPreset | null | undefined;
  buyerName?: string | null | undefined;
  buyerTaxCode?: string | null | undefined;
  buyerEmail?: string | null | undefined;
  buyerAddress?: string | null | undefined;
  buyerPartyId?: string | null | undefined;
}

interface EditableRow {
  label: string;
  amount: string;
  percent: string;
  dueDate: string;
  dueTrigger: string;
}

export function installmentsQueryKey(envelopeId: string): readonly ['sign', 'installments', string] {
  return ['sign', 'installments', envelopeId];
}

export function InstallmentScheduleCard({
  slug,
  envelopeId,
  envelopeTitle,
  envelopeStatus,
  sourceKind,
  sourceId,
  canEdit,
  initialTotalAmount,
  initialPreset,
  buyerName,
  buyerTaxCode,
  buyerEmail,
  buyerAddress,
  buyerPartyId,
}: InstallmentScheduleCardProps) {
  const t = useTranslations('sign.installments');
  const locale = useLocale();
  const f = useFormat();
  const idPrefix = useId();
  useModulesVersion();
  const activeModules = safeInstalledModules();
  const hasFinance = activeModules.includes('finance');
  const hasCrm = activeModules.includes('crm');
  const keptEntityId = useKeptEntity(slug);

  const isConfidential = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
  const isClosed = envelopeStatus === 'voided' || envelopeStatus === 'declined' || envelopeStatus === 'expired';

  const entitiesQueryEnabled =
    hasFinance &&
    canEdit &&
    !isConfidential &&
    typeof orpc.bookEntities?.list?.queryOptions === 'function';
  const bookEntitiesQuery = useQuery({
    ...(entitiesQueryEnabled
      ? orpc.bookEntities.list.queryOptions()
      : { queryKey: ['bookEntities', 'list', 'disabled'] as const, queryFn: async () => [] }),
    enabled: entitiesQueryEnabled,
    staleTime: 60_000,
    retry: false,
  });
  const entityId = useMemo(
    () => (hasFinance ? chooseEntity(bookEntitiesQuery.data ?? [], keptEntityId) : null),
    [hasFinance, bookEntitiesQuery.data, keptEntityId],
  );

  const listQuery = useQuery({
    queryKey: installmentsQueryKey(envelopeId),
    queryFn: () => signApi.listInstallments(envelopeId),
    enabled: !isConfidential,
  });

  const quoteQueryEnabled =
    hasCrm &&
    sourceKind === 'crm_quote' &&
    Boolean(sourceId) &&
    !isConfidential &&
    typeof orpc.crm?.quotes?.get?.queryOptions === 'function';
  const linkedQuoteQuery = useQuery({
    ...(quoteQueryEnabled
      ? orpc.crm.quotes.get.queryOptions({ input: { quoteId: sourceId ?? '' } })
      : { queryKey: ['crm', 'quotes', 'get', 'disabled'] as const, queryFn: async () => null }),
    enabled: quoteQueryEnabled,
    retry: false,
  });

  const seriesQueryEnabled =
    hasFinance &&
    canEdit &&
    !isConfidential &&
    typeof orpc.einvoice?.series?.list?.queryOptions === 'function';
  const seriesQuery = useQuery({
    ...(seriesQueryEnabled
      ? orpc.einvoice.series.list.queryOptions()
      : { queryKey: ['einvoice', 'series', 'list', 'disabled'] as const, queryFn: async () => [] }),
    enabled: seriesQueryEnabled,
    retry: false,
  });

  const paymentCollectionEnabled =
    hasFinance &&
    !isConfidential &&
    typeof orpc.paymentCollection?.listIntents?.queryOptions === 'function';
  const paymentCollectionQuery = useQuery({
    ...(paymentCollectionEnabled
      ? orpc.paymentCollection.listIntents.queryOptions({ input: { limit: 100 } })
      : {
          queryKey: ['paymentCollection', 'listIntents', 'disabled'] as const,
          queryFn: async () => [] as PaymentCollectionIntentView[],
        }),
    enabled: paymentCollectionEnabled,
    retry: false,
  });

  const collectionIntentByCode = useMemo(() => {
    const nowMs = Date.now();
    const map = new Map<string, PaymentCollectionIntentView>();
    for (const intent of paymentCollectionQuery.data ?? []) {
      if (intent.referenceKind !== 'deposit') continue;
      if (intent.status !== 'pending' && intent.status !== 'paid') continue;
      if (intent.status === 'pending' && intent.expiresAt && new Date(intent.expiresAt).getTime() <= nowMs) continue;
      const existing = map.get(intent.referenceId);
      if (!existing || (intent.status === 'paid' && existing.status !== 'paid')) {
        map.set(intent.referenceId, intent);
      }
    }
    return map;
  }, [paymentCollectionQuery.data]);

  const defaultSeriesId = useMemo(() => {
    const all = seriesQuery.data ?? [];
    const filtered = entityId ? all.filter((s) => s.legalEntityId === entityId) : all;
    const picked = filtered.find((s) => s.isDefault) ?? filtered[0] ?? null;
    return picked?.id ?? null;
  }, [seriesQuery.data, entityId]);

  const normalizedInitialTotal = normalizePositiveWholeVnd(initialTotalAmount);
  const linkedQuoteTotal = normalizePositiveWholeVnd(linkedQuoteQuery.data?.total);
  const suggestedTotal = normalizedInitialTotal ?? linkedQuoteTotal;
  const validInitialPreset = isSignInstallmentPreset(initialPreset) ? initialPreset : null;

  const [totalInput, setTotalInput] = useState(() => normalizedInitialTotal ?? '');
  const [userEditedTotal, setUserEditedTotal] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<SignInstallmentPreset | null>(validInitialPreset);
  const [editing, setEditing] = useState(false);
  const [draftRows, setDraftRows] = useState<EditableRow[]>([]);
  const [vyDraftNote, setVyDraftNote] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [expandedQrId, setExpandedQrId] = useState<string | null>(null);
  const [remindingItem, setRemindingItem] = useState<SignEnvelopeInstallmentRecordContract | null>(null);
  const [createdDraftIdsByInstallment, setCreatedDraftIdsByInstallment] = useState<Record<string, string>>({});
  const [creatingDraftForId, setCreatingDraftForId] = useState<string | null>(null);
  const [creatingPaymentLinkForId, setCreatingPaymentLinkForId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [combinedDraftId, setCombinedDraftId] = useState<string | null>(null);

  useEffect(() => {
    if (!userEditedTotal && totalInput === '' && suggestedTotal) {
      setTotalInput(suggestedTotal);
    }
  }, [userEditedTotal, totalInput, suggestedTotal]);

  useEffect(() => {
    if (validInitialPreset) {
      setSelectedPreset((prev) => prev ?? validInitialPreset);
    }
  }, [validInitialPreset]);

  const effectiveTotalInput = userEditedTotal || totalInput !== '' ? totalInput : (suggestedTotal ?? '');

  const resolvedBuyerName =
    linkedQuoteQuery.data?.buyer?.name?.trim() ||
    linkedQuoteQuery.data?.partyName?.trim() ||
    buyerName?.trim() ||
    null;
  const resolvedBuyerTaxCode = linkedQuoteQuery.data?.buyer?.taxCode?.trim() || buyerTaxCode?.trim() || null;
  const resolvedBuyerEmail = linkedQuoteQuery.data?.buyer?.email?.trim() || buyerEmail?.trim() || null;
  const resolvedBuyerAddress = linkedQuoteQuery.data?.buyer?.address?.trim() || buyerAddress?.trim() || null;
  const resolvedBuyerPartyId = linkedQuoteQuery.data?.partyId ?? buyerPartyId ?? null;

  const replaceMutation = useMutation({
    mutationFn: (input: {
      preset?: SignInstallmentPreset;
      totalAmount?: string;
      items?: SignInstallmentDraftItemInput[];
    }) => signApi.replaceInstallments({ envelopeId, ...input }),
    onSuccess: (data) => {
      queryClient.setQueryData(installmentsQueryKey(envelopeId), data);
      setEditing(false);
      setVyDraftNote(null);
      setLocalError(null);
      setSelectedIds([]);
      setCombinedDraftId(null);
      toast(t('savedToast'));
    },
  });

  const markPaidMutation = useMutation({
    mutationFn: (installmentId: string) => signApi.markInstallmentPaid({ envelopeId, installmentId }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: installmentsQueryKey(envelopeId) });
      toast(t('markedPaidToast'));
    },
  });

  const waiveMutation = useMutation({
    mutationFn: (installmentId: string) => signApi.waiveInstallment({ envelopeId, installmentId }),
    onSuccess: async (_data, installmentId) => {
      setSelectedIds((prev) => prev.filter((id) => id !== installmentId));
      setCombinedDraftId(null);
      await queryClient.invalidateQueries({ queryKey: installmentsQueryKey(envelopeId) });
      toast(t('waivedToast'));
    },
  });

  const setAutoRemindMutation = useMutation({
    mutationFn: (input: { installmentId: string; autoRemindEnabled: boolean }) =>
      signApi.setInstallmentAutoRemind({
        envelopeId,
        installmentId: input.installmentId,
        autoRemindEnabled: input.autoRemindEnabled,
      }),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: installmentsQueryKey(envelopeId) });
      toast(updated.autoRemindEnabled ? t('autoRemindEnabledToast') : t('autoRemindDisabledToast'), 'success');
    },
  });

  const createDraftInvoiceMutation = useMutation({
    mutationFn: async (item: SignEnvelopeInstallmentRecordContract) => {
      setCreatingDraftForId(item.id);
      const payload = buildInstallmentEInvoiceDraftSaveInput({
        installment: item,
        envelopeTitle: envelopeTitle ?? null,
        seriesId: defaultSeriesId,
        legalEntityId: entityId ?? null,
        buyerName: resolvedBuyerName,
        buyerTaxCode: resolvedBuyerTaxCode,
        buyerEmail: resolvedBuyerEmail,
        buyerAddress: resolvedBuyerAddress,
        buyerPartyId: resolvedBuyerPartyId,
        unit: t('draftInvoiceLineUnit'),
        draftId: createdDraftIdsByInstallment[item.id] ?? null,
      });
      const draft = await client.einvoice.drafts.save(payload);
      return { installmentId: item.id, draftId: draft.id };
    },
    onSuccess: ({ installmentId, draftId }) => {
      setCreatedDraftIdsByInstallment((prev) => ({ ...prev, [installmentId]: draftId }));
      toast(t('draftInvoiceCreatedToast'), 'success');
      if (typeof orpc.einvoice?.drafts?.key === 'function') {
        void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
    onSettled: () => {
      setCreatingDraftForId(null);
    },
  });

  const createCombinedDraftInvoiceMutation = useMutation({
    mutationFn: async (selected: SignEnvelopeInstallmentRecordContract[]) => {
      const payload = buildCombinedInstallmentsEInvoiceDraftSaveInput({
        installments: selected,
        envelopeTitle: envelopeTitle ?? null,
        seriesId: defaultSeriesId,
        legalEntityId: entityId ?? null,
        buyerName: resolvedBuyerName,
        buyerTaxCode: resolvedBuyerTaxCode,
        buyerEmail: resolvedBuyerEmail,
        buyerAddress: resolvedBuyerAddress,
        buyerPartyId: resolvedBuyerPartyId,
        unit: t('draftInvoiceLineUnit'),
        draftId: combinedDraftId,
      });
      const draft = await client.einvoice.drafts.save(payload);
      return { draftId: draft.id, count: selected.length };
    },
    onSuccess: ({ draftId, count }) => {
      setCombinedDraftId(draftId);
      toast(t('combinedDraftInvoiceCreatedToast', { count: String(count) }), 'success');
      if (typeof orpc.einvoice?.drafts?.key === 'function') {
        void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const createPaymentLinkMutation = useMutation({
    mutationFn: async (item: SignEnvelopeInstallmentRecordContract) => {
      setCreatingPaymentLinkForId(item.id);
      const bankCode = data?.bank?.bankCode?.trim() || undefined;
      return client.paymentCollection.createIntent({
        provider: 'sandbox',
        referenceKind: 'deposit',
        referenceId: item.paymentCode,
        ...(resolvedBuyerPartyId ? { partyId: resolvedBuyerPartyId } : {}),
        amount: item.amount,
        currency: 'VND',
        ...(bankCode ? { bankCode } : {}),
        ...(item.emvcoPayload ? { qrData: item.emvcoPayload } : {}),
        description: `${item.label} (${item.paymentCode})`.slice(0, 500),
      });
    },
    onSuccess: async () => {
      toast(t('paymentLinkCreatedToast'), 'success');
      if (typeof orpc.paymentCollection?.listIntents?.key === 'function') {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listIntents.key() });
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
    onSettled: () => {
      setCreatingPaymentLinkForId(null);
    },
  });

  const vyExtractMutation = useMutation({
    mutationFn: () => {
      const cleanedTotal = effectiveTotalInput.replace(/[,\s._]/g, '').trim();
      return signApi.extractInstallments({
        envelopeId,
        totalAmount: WHOLE_VND_RE.test(cleanedTotal) && cleanedTotal !== '0' ? cleanedTotal : null,
        language: locale === 'en' ? 'en' : 'vi',
      });
    },
    onSuccess: (res) => {
      setLocalError(null);
      if (res.items.length > 0) {
        setDraftRows(
          res.items.map((item) => ({
            label: item.label,
            amount: item.amount,
            percent: item.percent ?? '',
            dueDate: item.dueDate ?? '',
            dueTrigger: item.dueTrigger ?? '',
          })),
        );
        if (res.totalAmount) {
          setUserEditedTotal(true);
          setTotalInput(res.totalAmount);
        }
        setVyDraftNote(res.note ?? t('vyDraftBanner'));
        setEditing(true);
      } else if (res.note) {
        setVyDraftNote(res.note);
      }
    },
  });

  if (isConfidential) return null;

  const data = listQuery.data;
  const items = data?.items ?? [];
  const hasPaidRows = items.some((item) => item.status === 'paid');
  const editableNow = canEdit && !isClosed && !hasPaidRows;
  const eligibleNonWaivedItems = items.filter((item) => item.status !== 'waived');
  const canCombineDraftInvoice = hasFinance && canEdit && !isClosed && eligibleNonWaivedItems.length >= 2;
  const paidEligibleItems = eligibleNonWaivedItems.filter((item) => item.status === 'paid');
  const selectedIdSet = new Set(selectedIds);
  const selectedItems = eligibleNonWaivedItems.filter((item) => selectedIdSet.has(item.id));
  const combinedTotal = selectedItems.length >= 2 ? sumInstallmentsDecimal(selectedItems) : '0';

  const updateSelection = (nextIds: string[]) => {
    setSelectedIds(nextIds);
    setCombinedDraftId(null);
  };

  const handleApplyPreset = (preset: SignInstallmentPreset) => {
    setSelectedPreset(preset);
    const cleaned = effectiveTotalInput.replace(/[,\s._]/g, '').trim();
    if (!WHOLE_VND_RE.test(cleaned) || cleaned === '0') {
      setLocalError(t('invalidTotalError'));
      return;
    }
    setLocalError(null);
    replaceMutation.mutate({ preset, totalAmount: cleaned });
  };

  const handleStartEdit = () => {
    setLocalError(null);
    setVyDraftNote(null);
    if (items.length > 0) {
      setDraftRows(
        items.map((item) => ({
          label: item.label,
          amount: item.amount,
          percent: item.percent ?? '',
          dueDate: item.dueDate ?? '',
          dueTrigger: item.dueTrigger ?? '',
        })),
      );
    } else {
      setDraftRows([
        { label: 'Dot 1 - Dat coc', amount: '', percent: '50', dueDate: '', dueTrigger: '' },
        { label: 'Dot 2 - Nghiem thu', amount: '', percent: '50', dueDate: '', dueTrigger: '' },
      ]);
    }
    setEditing(true);
  };

  const handleSaveManual = () => {
    const prepared: SignInstallmentDraftItemInput[] = [];
    for (const row of draftRows) {
      const label = row.label.trim();
      const amount = row.amount.replace(/[,\s._]/g, '').trim();
      if (!label || !WHOLE_VND_RE.test(amount) || amount === '0') {
        setLocalError(t('invalidItemsError'));
        return;
      }
      prepared.push({
        label,
        amount,
        percent: row.percent.trim() ? row.percent.trim() : null,
        dueDate: row.dueDate.trim() ? row.dueDate.trim() : null,
        dueTrigger: row.dueTrigger.trim() ? row.dueTrigger.trim() : null,
      });
    }
    setLocalError(null);
    replaceMutation.mutate({ items: prepared });
  };

  const handleCopyCode = async (code: string) => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      toast(t('copiedCode'));
    }
  };

  const busy =
    replaceMutation.isPending ||
    markPaidMutation.isPending ||
    waiveMutation.isPending ||
    setAutoRemindMutation.isPending ||
    createDraftInvoiceMutation.isPending ||
    createCombinedDraftInvoiceMutation.isPending ||
    createPaymentLinkMutation.isPending;

  const presetLabel = (preset: SignInstallmentPreset): string =>
    preset === '50_50' ? t('preset5050') : preset === '30_40_30' ? t('preset304030') : t('preset3070');

  return (
    <Card data-testid="sign-installments-card">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-sm">{t('title')}</CardTitle>
            <CardDescription className="text-xs">{t('subtitle')}</CardDescription>
          </div>
          {editableNow && !editing ? (
            <div className="flex flex-wrap items-center gap-2">
              <AiActionButton
                aiModule="sign"
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={vyExtractMutation.isPending || busy}
                onClick={() => vyExtractMutation.mutate()}
                data-testid="sign-installments-vy-extract"
              >
                {vyExtractMutation.isPending ? t('vyExtractLoading') : t('vyExtractButton')}
              </AiActionButton>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={busy}
                onClick={handleStartEdit}
                data-testid="sign-installments-edit"
              >
                {t('editSchedule')}
              </Button>
            </div>
          ) : null}
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        {data && !data.bank ? (
          <Alert>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span>{t('bankMissingHint')}</span>
              <Link
                to="/$slug/sign/settings"
                params={{ slug }}
                hash="sign-deposit-profile"
                className="font-medium underline underline-offset-2"
              >
                {t('openBankSettings')}
              </Link>
            </AlertDescription>
          </Alert>
        ) : null}

        {vyDraftNote ? (
          <Alert data-testid="sign-installments-vy-banner">
            <AlertDescription className="text-xs">{vyDraftNote}</AlertDescription>
          </Alert>
        ) : null}

        {editableNow && !editing ? (
          <div className="space-y-2 rounded-lg border border-border/70 p-3">
            {selectedPreset && items.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-installments-handoff-preset-hint">
                {t('handoffPresetHint', { preset: presetLabel(selectedPreset) })}
              </p>
            ) : null}
            <Label htmlFor={`${idPrefix}-total`} className="text-xs">
              {t('totalAmountLabel')}
            </Label>
            <Input
              id={`${idPrefix}-total`}
              inputMode="numeric"
              value={effectiveTotalInput}
              onChange={(e) => {
                setUserEditedTotal(true);
                setTotalInput(e.target.value);
              }}
              placeholder={t('totalAmountPlaceholder')}
              data-testid="sign-installments-total-input"
            />
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-xs text-muted-foreground">{t('presetsLabel')}:</span>
              {(['50_50', '30_40_30', '30_70'] as const).map((preset) => (
                <Button
                  key={preset}
                  type="button"
                  size="sm"
                  variant={selectedPreset === preset ? 'default' : 'secondary'}
                  aria-pressed={selectedPreset === preset}
                  className="min-h-11 sm:min-h-9"
                  disabled={busy}
                  onClick={() => handleApplyPreset(preset)}
                  data-selected={selectedPreset === preset ? 'true' : undefined}
                  data-testid={`sign-installments-preset-${preset}`}
                >
                  {presetLabel(preset)}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {editing ? (
          <div className="space-y-3 rounded-lg border border-border p-3" data-testid="sign-installments-editor">
            {draftRows.map((row, idx) => (
              <div key={idx} className="space-y-2 rounded-md border border-border/60 p-2.5">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={`${idPrefix}-label-${idx}`} className="text-xs">
                      {t('milestoneLabel')}
                    </Label>
                    <Input
                      id={`${idPrefix}-label-${idx}`}
                      value={row.label}
                      onChange={(e) => {
                        const next = [...draftRows];
                        next[idx] = { ...row, label: e.target.value };
                        setDraftRows(next);
                      }}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`${idPrefix}-amount-${idx}`} className="text-xs">
                      {t('milestoneAmount')}
                    </Label>
                    <Input
                      id={`${idPrefix}-amount-${idx}`}
                      inputMode="numeric"
                      value={row.amount}
                      onChange={(e) => {
                        const next = [...draftRows];
                        next[idx] = { ...row, amount: e.target.value };
                        setDraftRows(next);
                      }}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={`${idPrefix}-due-${idx}`} className="text-xs">
                      {t('milestoneDueDate')}
                    </Label>
                    <Input
                      id={`${idPrefix}-due-${idx}`}
                      type="date"
                      value={row.dueDate}
                      onChange={(e) => {
                        const next = [...draftRows];
                        next[idx] = { ...row, dueDate: e.target.value };
                        setDraftRows(next);
                      }}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`${idPrefix}-trigger-${idx}`} className="text-xs">
                      {t('milestoneTrigger')}
                    </Label>
                    <Input
                      id={`${idPrefix}-trigger-${idx}`}
                      value={row.dueTrigger}
                      onChange={(e) => {
                        const next = [...draftRows];
                        next[idx] = { ...row, dueTrigger: e.target.value };
                        setDraftRows(next);
                      }}
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 sm:min-h-9 text-xs"
                    onClick={() => setDraftRows(draftRows.filter((_, i) => i !== idx))}
                  >
                    {t('removeMilestone')}
                  </Button>
                </div>
              </div>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() =>
                  setDraftRows([
                    ...draftRows,
                    { label: `Dot ${draftRows.length + 1}`, amount: '', percent: '', dueDate: '', dueTrigger: '' },
                  ])
                }
              >
                {t('addMilestone')}
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 sm:min-h-9"
                  disabled={busy}
                  onClick={() => {
                    setEditing(false);
                    setVyDraftNote(null);
                    setLocalError(null);
                  }}
                >
                  {t('cancelEdit')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  disabled={busy}
                  onClick={handleSaveManual}
                  data-testid="sign-installments-save"
                >
                  {replaceMutation.isPending ? t('savingSchedule') : t('saveSchedule')}
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {localError ? <ErrorText>{localError}</ErrorText> : null}
        {replaceMutation.error ? <ErrorText>{errorMessage(replaceMutation.error)}</ErrorText> : null}
        {markPaidMutation.error ? <ErrorText>{errorMessage(markPaidMutation.error)}</ErrorText> : null}
        {waiveMutation.error ? <ErrorText>{errorMessage(waiveMutation.error)}</ErrorText> : null}
        {setAutoRemindMutation.error ? <ErrorText>{errorMessage(setAutoRemindMutation.error)}</ErrorText> : null}

        {items.length > 0 ? (
          <div className="space-y-2.5">
            {data ? (
              <div className="grid grid-cols-3 gap-2 rounded-md bg-muted/40 p-2 text-xs">
                <div>
                  <span className="block text-muted-foreground">{t('summaryTotal')}</span>
                  <span className="font-semibold tabular-nums">{f.money(data.totalAmount, 'VND')}</span>
                </div>
                <div>
                  <span className="block text-muted-foreground">{t('summaryPaid')}</span>
                  <span className="font-semibold tabular-nums">{f.money(data.paidAmount, 'VND')}</span>
                </div>
                <div>
                  <span className="block text-muted-foreground">{t('summaryPending')}</span>
                  <span className="font-semibold tabular-nums">{f.money(data.pendingAmount, 'VND')}</span>
                </div>
              </div>
            ) : null}

            {canCombineDraftInvoice ? (
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9 text-xs"
                    disabled={busy || paidEligibleItems.length === 0}
                    onClick={() => updateSelection(paidEligibleItems.map((item) => item.id))}
                    data-testid="sign-installments-select-paid"
                  >
                    {t('selectPaidInstallments')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9 text-xs"
                    disabled={busy}
                    onClick={() => updateSelection(eligibleNonWaivedItems.map((item) => item.id))}
                    data-testid="sign-installments-select-all"
                  >
                    {t('selectAllInstallments')}
                  </Button>
                  {selectedItems.length > 0 ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 sm:min-h-9 text-xs"
                      disabled={busy}
                      onClick={() => updateSelection([])}
                      data-testid="sign-installments-select-clear"
                    >
                      {t('clearInstallmentSelection')}
                    </Button>
                  ) : null}
                </div>
                {selectedItems.length >= 2 ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs"
                    data-testid="sign-installments-combined-bar"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">
                        {t('combinedSelectedSummary', { count: String(selectedItems.length) })}
                      </span>
                      <span className="font-semibold tabular-nums text-foreground">
                        {f.money(combinedTotal, 'VND')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 sm:min-h-9 text-xs"
                        disabled={busy}
                        onClick={() => createCombinedDraftInvoiceMutation.mutate(selectedItems)}
                        data-testid="sign-installments-combined-draft-btn"
                      >
                        {createCombinedDraftInvoiceMutation.isPending
                          ? t('creatingCombinedDraftInvoice')
                          : combinedDraftId
                            ? t('updateCombinedDraftInvoice', { count: String(selectedItems.length) })
                            : t('createCombinedDraftInvoice', { count: String(selectedItems.length) })}
                      </Button>
                      {combinedDraftId ? (
                        <Link
                          to="/$slug/sales-invoices"
                          params={{ slug }}
                          className="inline-flex min-h-11 sm:min-h-9 items-center px-1 text-xs font-medium text-link underline underline-offset-2"
                          data-testid="sign-installments-combined-draft-link"
                        >
                          {t('openDraftInvoice')}
                        </Link>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {items.map((item) => {
              const linkedIntent = collectionIntentByCode.get(item.paymentCode) ?? null;
              const effectiveQr = linkedIntent?.qrData ?? item.emvcoPayload;
              const qrSvg =
                expandedQrId === item.id && effectiveQr
                  ? safeQrSvgPath(effectiveQr, SIGN_QR_QUIET_ZONE)
                  : null;
              const isSelected = selectedIdSet.has(item.id);
              return (
                <div
                  key={item.id}
                  className="space-y-2 rounded-lg border border-border/70 p-2.5 text-xs"
                  data-testid={`sign-installment-row-${item.seq}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      {canCombineDraftInvoice && item.status !== 'waived' ? (
                        <div className="flex min-h-11 min-w-11 sm:min-h-6 sm:min-w-6 items-center justify-center">
                          <Checkbox
                            id={`${idPrefix}-select-${item.id}`}
                            checked={isSelected}
                            disabled={busy}
                            aria-label={t('selectInstallmentAria', {
                              seq: String(item.seq),
                              label: item.label,
                            })}
                            onCheckedChange={(checked) => {
                              const next =
                                checked === true
                                  ? selectedIdSet.has(item.id)
                                    ? selectedIds
                                    : [...selectedIds, item.id]
                                  : selectedIds.filter((id) => id !== item.id);
                              updateSelection(next);
                            }}
                            data-testid={`sign-installment-select-${item.seq}`}
                          />
                        </div>
                      ) : null}
                      <div className="min-w-0">
                        <p className="font-medium text-foreground">
                          #{item.seq} {item.label}
                        </p>
                        <p className="font-semibold tabular-nums text-foreground">
                          {f.money(item.amount, 'VND')}
                          {item.percent ? ` (${item.percent}%)` : ''}
                        </p>
                      </div>
                    </div>
                    <Badge
                      variant={
                        item.status === 'paid' ? 'default' : item.status === 'waived' ? 'secondary' : 'outline'
                      }
                    >
                      {item.status === 'paid'
                        ? t('statusPaid')
                        : item.status === 'waived'
                          ? t('statusWaived')
                          : t('statusPending')}
                    </Badge>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                    <span className="font-mono">{item.paymentCode}</span>
                    {item.dueDate ? <span>{item.dueDate}</span> : null}
                    {item.dueTrigger ? <span>{item.dueTrigger}</span> : null}
                    {item.reminderCount > 0 ? (
                      <Badge
                        variant="secondary"
                        className="text-xs font-normal"
                        data-testid={`sign-installment-reminded-badge-${item.seq}`}
                      >
                        {item.lastRemindedAt
                          ? t('remindedCountWithDate', {
                              count: String(item.reminderCount),
                              date: item.lastRemindedAt.slice(0, 10),
                            })
                          : t('remindedCount', { count: String(item.reminderCount) })}
                      </Badge>
                    ) : null}
                    {linkedIntent ? (
                      <Badge
                        variant={linkedIntent.status === 'paid' ? 'default' : 'secondary'}
                        className="text-xs font-normal"
                        data-testid={`sign-installment-collection-badge-${item.seq}`}
                      >
                        {linkedIntent.status === 'paid' ? t('collectionPaidBadge') : t('collectionPendingBadge')}
                      </Badge>
                    ) : null}
                  </div>

                  {canEdit && !isClosed && item.status === 'pending' ? (
                    <div className="flex min-h-11 sm:min-h-8 items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        id={`${idPrefix}-auto-remind-${item.id}`}
                        checked={item.autoRemindEnabled}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          setAutoRemindMutation.mutate({
                            installmentId: item.id,
                            autoRemindEnabled: checked === true,
                          })
                        }
                        data-testid={`sign-installment-auto-remind-${item.seq}`}
                      />
                      <Label
                        htmlFor={`${idPrefix}-auto-remind-${item.id}`}
                        className="cursor-pointer text-xs font-normal text-muted-foreground"
                      >
                        {t('autoRemindToggleLabel')}
                      </Label>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 sm:min-h-9 text-xs"
                      onClick={() => void handleCopyCode(item.paymentCode)}
                    >
                      {t('copyCode')}
                    </Button>
                    {effectiveQr ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none"
                        onClick={() => setExpandedQrId(expandedQrId === item.id ? null : item.id)}
                        data-testid={`sign-installment-qr-toggle-${item.seq}`}
                      >
                        {expandedQrId === item.id ? t('hideQr') : t('showQr')}
                      </Button>
                    ) : null}
                    {hasFinance && canEdit && !isClosed && item.status === 'pending' && !linkedIntent ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none"
                        disabled={busy || creatingPaymentLinkForId === item.id}
                        onClick={() => createPaymentLinkMutation.mutate(item)}
                        data-testid={`sign-installment-create-payment-link-${item.seq}`}
                      >
                        {creatingPaymentLinkForId === item.id
                          ? t('creatingPaymentLink')
                          : t('createPaymentLinkButton')}
                      </Button>
                    ) : null}
                    {hasFinance && canEdit && !isClosed && item.status !== 'waived' ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 sm:min-h-9 text-xs"
                          disabled={busy || creatingDraftForId === item.id}
                          onClick={() => createDraftInvoiceMutation.mutate(item)}
                          data-testid={`sign-installment-draft-invoice-${item.seq}`}
                        >
                          {creatingDraftForId === item.id
                            ? t('creatingDraftInvoice')
                            : createdDraftIdsByInstallment[item.id]
                              ? t('updateDraftInvoice')
                              : t('createDraftInvoice')}
                        </Button>
                        {createdDraftIdsByInstallment[item.id] ? (
                          <Link
                            to="/$slug/sales-invoices"
                            params={{ slug }}
                            className="inline-flex min-h-11 sm:min-h-9 items-center px-1 text-xs font-medium text-link underline underline-offset-2"
                            data-testid={`sign-installment-draft-invoice-link-${item.seq}`}
                          >
                            {t('openDraftInvoice')}
                          </Link>
                        ) : null}
                      </>
                    ) : null}
                    {canEdit && item.status === 'pending' ? (
                      <>
                        {!isClosed ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 sm:min-h-9 text-xs"
                            disabled={busy}
                            onClick={() => setRemindingItem(item)}
                            data-testid={`sign-installment-remind-${item.seq}`}
                          >
                            {t('remindButton')}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 sm:min-h-9 text-xs"
                          disabled={busy}
                          onClick={() => markPaidMutation.mutate(item.id)}
                          data-testid={`sign-installment-mark-paid-${item.seq}`}
                        >
                          {t('markPaid')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 sm:min-h-9 text-xs"
                          disabled={busy}
                          onClick={() => waiveMutation.mutate(item.id)}
                        >
                          {t('waive')}
                        </Button>
                      </>
                    ) : null}
                  </div>

                  {qrSvg && qrSvg.ok ? (
                    <div
                      className="mt-2 flex flex-col items-center gap-1"
                      data-testid={`sign-installment-qr-panel-${item.seq}`}
                    >
                      <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                        <svg
                          viewBox={qrSvg.viewBox}
                          className="h-40 w-40"
                          role="img"
                          aria-label={`VietQR ${item.paymentCode}`}
                          shapeRendering="crispEdges"
                        >
                          <path d={qrSvg.d} fill="currentColor" />
                        </svg>
                      </div>
                      <p className="font-mono text-xs text-muted-foreground">{item.paymentCode}</p>
                    </div>
                  ) : null}
                </div>
              );
            })}
            {!hasFinance && canEdit && !isClosed ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-installments-finance-hint">
                {t('financeNotInstalledHint')}
              </p>
            ) : null}
          </div>
        ) : !editing ? (
          <p className="text-xs text-muted-foreground">{t('emptyHint')}</p>
        ) : null}
      </CardContent>

      {remindingItem ? (
        <InstallmentRemindDialog
          envelopeId={envelopeId}
          envelopeTitle={envelopeTitle ?? null}
          installment={remindingItem}
          bank={data?.bank ?? null}
          queryKey={installmentsQueryKey(envelopeId)}
          onClose={() => setRemindingItem(null)}
        />
      ) : null}
    </Card>
  );
}

export interface PublicInstallmentScheduleCardProps {
  installments: readonly SignPublicInstallmentItem[];
  bank?: SignPublicInstallmentBank | null;
}

export function PublicInstallmentScheduleCard({
  installments,
  bank,
}: PublicInstallmentScheduleCardProps) {
  const t = useTranslations('sign.installments');
  const f = useFormat();
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);

  if (installments.length === 0) return null;

  const handleCopy = async (code: string) => {
    const ok = await copyTextToClipboard(code);
    if (ok) {
      toast(t('copiedCode'));
    }
  };

  return (
    <Card className="mx-auto max-w-2xl" data-testid="sign-ceremony-installments-card">
      <CardHeader className="pb-3">
        <CardTitle className="text-sm">{t('publicTitle')}</CardTitle>
        <CardDescription className="text-xs">{t('publicSubtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2.5">
        {bank ? (
          <p className="rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
            {t('publicBankAccount', {
              bankName: bank.bankName,
              accountNumber: bank.accountNumber,
              accountHolder: bank.accountHolder,
            })}
          </p>
        ) : null}
        {installments.map((item) => {
          const pc = item.paymentCollection ?? null;
          const effectiveQrPayload = (pc && pc.status === 'pending' && pc.qrData) || item.emvcoPayload || null;
          const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
          const isPaid = item.status === 'paid' || pc?.status === 'paid';
          const qrSvg =
            expandedSeq === item.seq && effectiveQrPayload
              ? safeQrSvgPath(effectiveQrPayload, SIGN_QR_QUIET_ZONE)
              : null;
          return (
            <div
              key={item.seq}
              className="space-y-1.5 rounded-lg border border-border/70 p-2.5 text-xs"
              data-testid={`sign-ceremony-installment-${item.seq}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">
                    #{item.seq} {item.label}
                  </p>
                  <p className="font-semibold tabular-nums">
                    {f.money(item.amount, 'VND')}
                    {item.percent ? ` (${item.percent}%)` : ''}
                  </p>
                </div>
                <Badge
                  variant={
                    isPaid ? 'default' : item.status === 'waived' ? 'secondary' : 'outline'
                  }
                >
                  {isPaid
                    ? t('statusPaid')
                    : item.status === 'waived'
                      ? t('statusWaived')
                      : t('statusPending')}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                <span>
                  {t('paymentCodeLabel')}: <span className="font-mono text-foreground">{item.paymentCode}</span>
                </span>
                {pc?.virtualAccountNumber ? (
                  <span>
                    {t('collectionVaLabel')}:{' '}
                    <span className="font-mono text-foreground" data-testid={`sign-ceremony-installment-va-${item.seq}`}>
                      {pc.virtualAccountNumber}
                    </span>
                  </span>
                ) : null}
                {item.dueDate ? <span>{item.dueDate}</span> : null}
                {item.dueTrigger ? <span>{item.dueTrigger}</span> : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none"
                  onClick={() => void handleCopy(item.paymentCode)}
                >
                  {t('copyCode')}
                </Button>
                {pc?.virtualAccountNumber ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none"
                    onClick={() => {
                      void copyTextToClipboard(pc.virtualAccountNumber as string).then((ok) => {
                        if (ok) toast(t('copiedVaToast'));
                      });
                    }}
                  >
                    {t('copyVaButton')}
                  </Button>
                ) : null}
                {effectiveQrPayload ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none"
                    onClick={() => setExpandedSeq(expandedSeq === item.seq ? null : item.seq)}
                  >
                    {expandedSeq === item.seq ? t('hideQr') : t('showQr')}
                  </Button>
                ) : null}
                {pcPayUrl ? (
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${buttonVariants({ size: 'sm' })} min-h-11 sm:min-h-9 text-xs motion-reduce:transition-none`}
                    data-testid={`sign-ceremony-installment-pay-online-${item.seq}`}
                  >
                    {t('payOnlineButton')}
                  </a>
                ) : null}
              </div>
              {qrSvg && qrSvg.ok ? (
                <div className="mt-2 flex flex-col items-center gap-1">
                  <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                    <svg
                      viewBox={qrSvg.viewBox}
                      className="h-40 w-40"
                      role="img"
                      aria-label={`VietQR ${item.paymentCode}`}
                      shapeRendering="crispEdges"
                    >
                      <path d={qrSvg.d} fill="currentColor" />
                    </svg>
                  </div>
                  <p className="font-mono text-xs text-muted-foreground">{item.paymentCode}</p>
                </div>
              ) : null}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
