// SPDX-License-Identifier: AGPL-3.0-only
// Promo & voucher code management tab in CRM Deals workspace (#12387, Wave F1).
// Works 100% with AI off and zero setup; viewers are read-only; editors can create, edit,
// pause/resume, archive, copy codes, inspect redemption history, and optionally ask Uy for
// margin-safe campaign copy drafts (tainted until human review; zero chat drawers or auto-sends).
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_PROMO_CODE_RE,
  CRM_PROMO_COPY_CHANNELS,
  CRM_PROMO_DISCOUNT_KINDS,
  CRM_PROMO_STATUSES,
  CURRENCY_MINOR_UNITS,
  type CrmPromoCopyChannel,
  type CrmPromoDiscountKind,
  type CrmPromoStatus,
  type PromoCodeSummary,
  type PromoCopyDraftContent,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ProposalSurface } from './proposal-surface.tsx';
import { DataTable, Empty, ErrorText, Field, LoadError, MoneyText, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type StatusFilter = 'all' | CrmPromoStatus;

interface PromoFormState {
  code: string;
  name: string;
  description: string;
  discountKind: CrmPromoDiscountKind;
  discountValue: string;
  currency: string;
  minOrderAmount: string;
  maxDiscountAmount: string;
  startsAt: string;
  expiresAt: string;
  maxTotalUses: string;
  maxUsesPerParty: string;
}

const STATUS_BADGE: Record<CrmPromoStatus, 'success' | 'warning' | 'outline'> = {
  active: 'success',
  paused: 'warning',
  archived: 'outline',
};

function toDatetimeLocal(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function emptyPromoForm(baseCurrency: string, initialCode = ''): PromoFormState {
  return {
    code: initialCode,
    name: '',
    description: '',
    discountKind: 'percent',
    discountValue: '10',
    currency: baseCurrency,
    minOrderAmount: '',
    maxDiscountAmount: '',
    startsAt: '',
    expiresAt: '',
    maxTotalUses: '',
    maxUsesPerParty: '1',
  };
}

function formFromPromo(promo: PromoCodeSummary, baseCurrency: string): PromoFormState {
  return {
    code: promo.code,
    name: promo.name,
    description: promo.description ?? '',
    discountKind: promo.discountKind,
    discountValue: promo.discountValue,
    currency: promo.currency ?? (promo.discountKind === 'fixed' ? baseCurrency : ''),
    minOrderAmount: promo.minOrderAmount ?? '',
    maxDiscountAmount: promo.maxDiscountAmount ?? '',
    startsAt: toDatetimeLocal(promo.startsAt),
    expiresAt: toDatetimeLocal(promo.expiresAt),
    maxTotalUses: promo.maxTotalUses !== null ? String(promo.maxTotalUses) : '',
    maxUsesPerParty: promo.maxUsesPerParty !== null ? String(promo.maxUsesPerParty) : '',
  };
}

function cleanDecimalInput(raw: string): string | null {
  const compact = raw.trim().replace(/\s+/g, '').replace(',', '.');
  if (!compact) return null;
  return /^\d+(?:\.\d{1,4})?$/.test(compact) ? compact : null;
}

function cleanPositiveInt(raw: string, max = 1_000_000): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 1 && parsed <= max ? parsed : null;
}

export function PromoCodesTab({ canEdit, baseCurrency }: { canEdit: boolean; baseCurrency: string }) {
  const t = useTranslations('deals.promos');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<PromoCodeSummary | null>(null);
  const [form, setForm] = useState<PromoFormState>(() => emptyPromoForm(baseCurrency));
  const [formError, setFormError] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);

  // Uy optional margin-safe campaign copy drafter state (read-only AI; zero chat drawer).
  const [aiOpen, setAiOpen] = useState(false);
  const [aiPromoId, setAiPromoId] = useState('');
  const [aiGoal, setAiGoal] = useState('');
  const [aiAudience, setAiAudience] = useState('');
  const [aiChannel, setAiChannel] = useState<CrmPromoCopyChannel>('social');
  const [aiMarginNote, setAiMarginNote] = useState('');
  const [aiDraft, setAiDraft] = useState<PromoCopyDraftContent | null>(null);
  const [aiStatusText, setAiStatusText] = useState<string | null>(null);

  const trimmedSearch = search.trim().slice(0, 64);
  const listQuery = useInfiniteQuery({
    queryKey: [...orpc.crm.promoCodes.key(), 'list', statusFilter, trimmedSearch],
    initialPageParam: undefined as { createdAt: string; id: string } | undefined,
    queryFn: ({ pageParam }) =>
      client.crm.promoCodes.list({
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (lastPage) => lastPage.next ?? undefined,
  });

  const detailQuery = useQuery({
    ...orpc.crm.promoCodes.get.queryOptions({ input: { promoCodeId: detailId ?? '' } }),
    enabled: detailId !== null,
  });

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: orpc.crm.promoCodes.key() });

  const createMutation = useMutation(
    orpc.crm.promoCodes.create.mutationOptions({
      onSuccess: () => {
        setDialogOpen(false);
        setEditing(null);
        setFormError(null);
        invalidate();
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.crm.promoCodes.update.mutationOptions({
      onSuccess: () => {
        setDialogOpen(false);
        setEditing(null);
        setFormError(null);
        invalidate();
      },
    }),
  );

  const statusMutation = useMutation(
    orpc.crm.promoCodes.setStatus.mutationOptions({
      onSuccess: invalidate,
    }),
  );

  const draftCopyMutation = useMutation({
    mutationFn: () =>
      client.crm.promoCodes.draftCopy({
        ...(aiPromoId ? { promoCodeId: aiPromoId } : {}),
        goal: aiGoal.trim(),
        ...(aiAudience.trim() ? { audience: aiAudience.trim() } : {}),
        channel: aiChannel,
        ...(aiMarginNote.trim() ? { marginNote: aiMarginNote.trim() } : {}),
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      if (res.state === 'ok' && res.draft) {
        setAiDraft(res.draft);
        setAiStatusText(t('aiDraftReady'));
      } else {
        setAiDraft(null);
        setAiStatusText(t(`aiState.${res.state}`));
      }
    },
  });

  const items = useMemo(
    () => listQuery.data?.pages.flatMap((page) => page.items) ?? [],
    [listQuery.data],
  );
  const aiStopped = listQuery.data?.pages[0]?.aiStopped === true;
  const currencyOptions = useMemo(() => {
    const known = Object.keys(CURRENCY_MINOR_UNITS);
    return known.includes(baseCurrency) ? known : [baseCurrency, ...known];
  }, [baseCurrency]);

  const openCreate = (initialCode = '') => {
    setEditing(null);
    setForm(emptyPromoForm(baseCurrency, initialCode));
    setFormError(null);
    setDialogOpen(true);
  };

  const openEdit = (promo: PromoCodeSummary) => {
    setEditing(promo);
    setForm(formFromPromo(promo, baseCurrency));
    setFormError(null);
    setDialogOpen(true);
  };

  const copyCode = async (promo: PromoCodeSummary) => {
    try {
      await navigator.clipboard.writeText(promo.code);
      setCopiedId(promo.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === promo.id ? null : cur)), 2000);
    } catch {
      // Clipboard unavailable in restricted context.
    }
  };

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const code = form.code.trim().toUpperCase();
    const name = form.name.trim();
    if (!CRM_PROMO_CODE_RE.test(code)) {
      setFormError(t('errorCodeInvalid'));
      return;
    }
    if (!name) {
      setFormError(t('errorNameRequired'));
      return;
    }
    const discountValue = cleanDecimalInput(form.discountValue);
    if (!discountValue) {
      setFormError(t('errorDiscountInvalid'));
      return;
    }
    const minOrderAmount = form.minOrderAmount.trim() ? cleanDecimalInput(form.minOrderAmount) : null;
    if (form.minOrderAmount.trim() && !minOrderAmount) {
      setFormError(t('errorAmountInvalid'));
      return;
    }
    const maxDiscountAmount = form.maxDiscountAmount.trim() ? cleanDecimalInput(form.maxDiscountAmount) : null;
    if (form.maxDiscountAmount.trim() && !maxDiscountAmount) {
      setFormError(t('errorAmountInvalid'));
      return;
    }
    const maxTotalUses = form.maxTotalUses.trim() ? cleanPositiveInt(form.maxTotalUses, 1_000_000) : null;
    if (form.maxTotalUses.trim() && maxTotalUses === null) {
      setFormError(t('errorLimitInvalid'));
      return;
    }
    const maxUsesPerParty = form.maxUsesPerParty.trim() ? cleanPositiveInt(form.maxUsesPerParty, 10_000) : null;
    if (form.maxUsesPerParty.trim() && maxUsesPerParty === null) {
      setFormError(t('errorLimitInvalid'));
      return;
    }
    const startsAt = fromDatetimeLocal(form.startsAt);
    const expiresAt = fromDatetimeLocal(form.expiresAt);
    const currencyRequired = form.discountKind === 'fixed' || minOrderAmount !== null || maxDiscountAmount !== null;
    const currency = currencyRequired ? form.currency || baseCurrency : form.currency || null;

    if (editing) {
      const inUse = editing.redemptionCount > 0;
      updateMutation.mutate({
        promoCodeId: editing.id,
        version: editing.version,
        name,
        description: form.description.trim() || null,
        ...(!inUse
          ? {
              discountKind: form.discountKind,
              discountValue,
              currency,
              minOrderAmount,
              maxDiscountAmount,
            }
          : {}),
        startsAt,
        expiresAt,
        maxTotalUses,
        maxUsesPerParty,
      });
    } else {
      createMutation.mutate({
        code,
        name,
        description: form.description.trim() || null,
        discountKind: form.discountKind,
        discountValue,
        currency,
        minOrderAmount,
        maxDiscountAmount,
        startsAt,
        expiresAt,
        maxTotalUses,
        maxUsesPerParty,
      });
    }
  };

  const formatDiscount = (promo: PromoCodeSummary) => {
    if (promo.discountKind === 'percent') {
      return `${promo.discountValue}%`;
    }
    return formatMoney(promo.discountValue, locale, promo.currency ?? baseCurrency);
  };

  const head = [
    t('colCode'),
    t('colName'),
    t('colDiscount'),
    t('colUsage'),
    t('colValidity'),
    t('colStatus'),
    t('colActions'),
  ];

  const saving = createMutation.isPending || updateMutation.isPending;
  const activeError = formError ? null : (createMutation.error ?? updateMutation.error);

  return (
    <section className="space-y-4" data-testid="promo-codes-tab">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setAiOpen((open) => !open)}
              data-testid="promo-ai-toggle"
            >
              {t('aiDraftButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => openCreate()}
              data-testid="promo-create-btn"
            >
              {t('createButton')}
            </Button>
          </div>
        )}
      </div>

      {canEdit && aiOpen && (
        <ProposalSurface proposed className="space-y-3 p-4" data-testid="promo-ai-panel">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('aiPanelTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('aiPanelHint')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setAiOpen(false)}
            >
              {tCommon('close')}
            </Button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('aiGoalLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={400}
                  placeholder={t('aiGoalPlaceholder')}
                  value={aiGoal}
                  onChange={(e) => setAiGoal(e.target.value)}
                  data-testid="promo-ai-goal"
                />
              )}
            </Field>
            <Field label={t('aiAudienceLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={300}
                  placeholder={t('aiAudiencePlaceholder')}
                  value={aiAudience}
                  onChange={(e) => setAiAudience(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('aiChannelLabel')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  className="w-full"
                  value={aiChannel}
                  onChange={(e) => setAiChannel(e.target.value as CrmPromoCopyChannel)}
                >
                  {CRM_PROMO_COPY_CHANNELS.map((ch) => (
                    <NativeSelectOption key={ch} value={ch}>
                      {t(`channels.${ch}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
            <Field label={t('aiAttachPromoLabel')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  className="w-full"
                  value={aiPromoId}
                  onChange={(e) => setAiPromoId(e.target.value)}
                >
                  <NativeSelectOption value="">{t('aiAttachPromoNone')}</NativeSelectOption>
                  {items
                    .filter((item) => item.status !== 'archived')
                    .map((item) => (
                      <NativeSelectOption key={item.id} value={item.id}>
                        {item.code} - {item.name}
                      </NativeSelectOption>
                    ))}
                </NativeSelect>
              )}
            </Field>
          </div>
          <Field label={t('aiMarginNoteLabel')}>
            {(c) => (
              <Input
                {...c}
                maxLength={200}
                placeholder={t('aiMarginNotePlaceholder')}
                value={aiMarginNote}
                onChange={(e) => setAiMarginNote(e.target.value)}
              />
            )}
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={draftCopyMutation.isPending}
              disabled={aiGoal.trim().length < 3 || aiStopped}
              onClick={() => draftCopyMutation.mutate()}
              data-testid="promo-ai-submit"
            >
              {t('aiGenerate')}
            </Button>
            {aiStopped && (
              <span className="text-xs text-muted-foreground">{t('aiState.paused')}</span>
            )}
          </div>
          {draftCopyMutation.error && <ErrorText>{errorMessage(draftCopyMutation.error)}</ErrorText>}
          {aiStatusText && (
            <p className="text-xs text-foreground" role="status">
              {aiStatusText}
            </p>
          )}
          {aiDraft && (
            <Card className="block space-y-2.5 p-3.5 text-sm" data-testid="promo-ai-result">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge variant="outline">{aiDraft.suggestedCode}</Badge>
                  <span className="font-semibold text-foreground">{aiDraft.headline}</span>
                </div>
                {!aiPromoId && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => openCreate(aiDraft.suggestedCode)}
                    data-testid="promo-ai-use-code"
                  >
                    {t('aiUseCode')}
                  </Button>
                )}
              </div>
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">{t('aiResultPost')}</p>
                <p className="whitespace-pre-line text-foreground">{aiDraft.shortPost}</p>
              </div>
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">{t('aiResultChat')}</p>
                <p className="whitespace-pre-line text-foreground">{aiDraft.chatMessage}</p>
              </div>
              <p className="text-xs text-muted-foreground">
                <span className="font-medium">{t('aiResultCta')}: </span>
                {aiDraft.ctaLabel}
              </p>
              <p className="rounded-md border border-border bg-muted/40 p-2 text-xs text-muted-foreground">
                {aiDraft.marginGuardNote}
              </p>
            </Card>
          )}
        </ProposalSurface>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t('searchLabel')}
          placeholder={t('searchPlaceholder')}
          maxLength={64}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:w-64"
          data-testid="promo-search"
        />
        <NativeSelect
          size="sm"
          aria-label={t('filterStatusLabel')}
          className={`w-auto min-w-36 ${PHONE_TARGET}`}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          data-testid="promo-status-filter"
        >
          <NativeSelectOption value="all">{t('statusAll')}</NativeSelectOption>
          {CRM_PROMO_STATUSES.map((st) => (
            <NativeSelectOption key={st} value={st}>
              {t(`status.${st}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {statusMutation.error && <ErrorText>{errorMessage(statusMutation.error)}</ErrorText>}

      {listQuery.isPending ? (
        <TableSkeleton columns={head.length} />
      ) : listQuery.error && items.length === 0 ? (
        <LoadError error={listQuery.error} refetch={() => listQuery.refetch()} isFetching={listQuery.isFetching} />
      ) : items.length === 0 ? (
        <Empty title={search.trim() || statusFilter !== 'all' ? t('emptyFiltered') : t('emptyTitle')} />
      ) : (
        <DataTable head={head} stacked>
          {items.map((promo) => (
            <TableRow key={promo.id} data-testid="promo-row">
              <TableCell className="font-mono text-sm font-semibold text-foreground">
                <button
                  type="button"
                  onClick={() => setDetailId(promo.id)}
                  className={`inline-flex items-center rounded-sm text-left hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
                >
                  {promo.code}
                </button>
              </TableCell>
              <TableCell className="text-sm">
                <p className="font-medium text-foreground">{promo.name}</p>
                {promo.minOrderAmount && (
                  <p className="text-xs text-muted-foreground">
                    {t('minOrderShort', {
                      amount: formatMoney(promo.minOrderAmount, locale, promo.currency ?? baseCurrency),
                    })}
                  </p>
                )}
              </TableCell>
              <TableCell className="text-sm">
                <MoneyText>{formatDiscount(promo)}</MoneyText>
                {promo.maxDiscountAmount && (
                  <p className="text-xs text-muted-foreground">
                    {t('maxDiscountShort', {
                      amount: formatMoney(promo.maxDiscountAmount, locale, promo.currency ?? baseCurrency),
                    })}
                  </p>
                )}
              </TableCell>
              <TableCell className="text-sm tabular-nums">
                {promo.maxTotalUses !== null
                  ? `${promo.redemptionCount} / ${promo.maxTotalUses}`
                  : String(promo.redemptionCount)}
                {promo.maxUsesPerParty !== null && (
                  <p className="text-xs text-muted-foreground">
                    {t('perPartyShort', { count: String(promo.maxUsesPerParty) })}
                  </p>
                )}
              </TableCell>
              <TableCell className="text-sm tabular-nums text-muted-foreground">
                {promo.expiresAt ? formatDate(promo.expiresAt.slice(0, 10), locale) : t('noExpiry')}
              </TableCell>
              <TableCell className="text-sm">
                <Badge variant={STATUS_BADGE[promo.status]}>{t(`status.${promo.status}`)}</Badge>
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void copyCode(promo)}
                  >
                    {copiedId === promo.id ? t('copied') : t('copy')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => setDetailId(promo.id)}
                  >
                    {t('history')}
                  </Button>
                  {canEdit && promo.status !== 'archived' && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => openEdit(promo)}
                      >
                        {t('edit')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        disabled={statusMutation.isPending}
                        onClick={() =>
                          statusMutation.mutate({
                            promoCodeId: promo.id,
                            version: promo.version,
                            status: promo.status === 'active' ? 'paused' : 'active',
                          })
                        }
                      >
                        {promo.status === 'active' ? t('pause') : t('resume')}
                      </Button>
                      <ConfirmDialog
                        title={t('archiveTitle')}
                        description={t('archiveDescription', { code: promo.code })}
                        confirm={t('archiveConfirm')}
                        destructive
                        render={<Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} />}
                        onConfirm={() =>
                          statusMutation.mutate({
                            promoCodeId: promo.id,
                            version: promo.version,
                            status: 'archived',
                          })
                        }
                      >
                        {t('archive')}
                      </ConfirmDialog>
                    </>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      {listQuery.hasNextPage && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={listQuery.isFetchingNextPage}
            onClick={() => void listQuery.fetchNextPage()}
            data-testid="promo-load-more"
          >
            {t('loadMore')}
          </Button>
        </div>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent closeLabel={tCommon('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? t('dialogEditTitle') : t('dialogCreateTitle')}</DialogTitle>
            <DialogDescription>{t('dialogDescription')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSave} className="space-y-3" data-testid="promo-form">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('fieldCode')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    disabled={Boolean(editing)}
                    maxLength={32}
                    placeholder="TET2027"
                    value={form.code}
                    onChange={(e) => setForm((prev) => ({ ...prev, code: e.target.value.toUpperCase() }))}
                    data-testid="promo-field-code"
                  />
                )}
              </Field>
              <Field label={t('fieldName')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    maxLength={120}
                    placeholder={t('fieldNamePlaceholder')}
                    value={form.name}
                    onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                    data-testid="promo-field-name"
                  />
                )}
              </Field>
            </div>
            <Field label={t('fieldDescription')}>
              {(c) => (
                <Textarea
                  {...c}
                  rows={2}
                  maxLength={500}
                  value={form.description}
                  onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
                />
              )}
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label={t('fieldDiscountKind')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="w-full"
                    disabled={Boolean(editing && editing.redemptionCount > 0)}
                    value={form.discountKind}
                    onChange={(e) => {
                      const nextKind = e.target.value as CrmPromoDiscountKind;
                      setForm((prev) => ({
                        ...prev,
                        discountKind: nextKind,
                        currency: nextKind === 'fixed' ? prev.currency || baseCurrency : prev.currency,
                      }));
                    }}
                    data-testid="promo-field-kind"
                  >
                    {CRM_PROMO_DISCOUNT_KINDS.map((kind) => (
                      <NativeSelectOption key={kind} value={kind}>
                        {t(`discountKind.${kind}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('fieldDiscountValue')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    inputMode="decimal"
                    disabled={Boolean(editing && editing.redemptionCount > 0)}
                    value={form.discountValue}
                    onChange={(e) => setForm((prev) => ({ ...prev, discountValue: e.target.value }))}
                    data-testid="promo-field-value"
                  />
                )}
              </Field>
              <Field label={t('fieldCurrency')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="w-full"
                    disabled={Boolean(editing && editing.redemptionCount > 0)}
                    value={
                      form.discountKind === 'fixed' || form.minOrderAmount.trim() || form.maxDiscountAmount.trim()
                        ? form.currency || baseCurrency
                        : form.currency
                    }
                    onChange={(e) => setForm((prev) => ({ ...prev, currency: e.target.value }))}
                  >
                    {form.discountKind === 'percent' && !form.minOrderAmount.trim() && !form.maxDiscountAmount.trim() && (
                      <NativeSelectOption value="">{t('currencyAny')}</NativeSelectOption>
                    )}
                    {currencyOptions.map((cur) => (
                      <NativeSelectOption key={cur} value={cur}>
                        {cur}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('fieldMinOrder')}>
                {(c) => (
                  <Input
                    {...c}
                    inputMode="decimal"
                    disabled={Boolean(editing && editing.redemptionCount > 0)}
                    placeholder="0"
                    value={form.minOrderAmount}
                    onChange={(e) => {
                      const next = e.target.value;
                      setForm((prev) => ({
                        ...prev,
                        minOrderAmount: next,
                        currency: next.trim() ? prev.currency || baseCurrency : prev.currency,
                      }));
                    }}
                  />
                )}
              </Field>
              <Field label={t('fieldMaxDiscount')}>
                {(c) => (
                  <Input
                    {...c}
                    inputMode="decimal"
                    disabled={Boolean(editing && editing.redemptionCount > 0)}
                    placeholder=""
                    value={form.maxDiscountAmount}
                    onChange={(e) => {
                      const next = e.target.value;
                      setForm((prev) => ({
                        ...prev,
                        maxDiscountAmount: next,
                        currency: next.trim() ? prev.currency || baseCurrency : prev.currency,
                      }));
                    }}
                  />
                )}
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('fieldStartsAt')}>
                {(c) => (
                  <Input
                    {...c}
                    type="datetime-local"
                    value={form.startsAt}
                    onChange={(e) => setForm((prev) => ({ ...prev, startsAt: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('fieldExpiresAt')}>
                {(c) => (
                  <Input
                    {...c}
                    type="datetime-local"
                    value={form.expiresAt}
                    onChange={(e) => setForm((prev) => ({ ...prev, expiresAt: e.target.value }))}
                  />
                )}
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('fieldMaxTotalUses')}>
                {(c) => (
                  <Input
                    {...c}
                    inputMode="numeric"
                    placeholder={t('unlimitedPlaceholder')}
                    value={form.maxTotalUses}
                    onChange={(e) => setForm((prev) => ({ ...prev, maxTotalUses: e.target.value }))}
                  />
                )}
              </Field>
              <Field label={t('fieldMaxUsesPerParty')}>
                {(c) => (
                  <Input
                    {...c}
                    inputMode="numeric"
                    placeholder={t('unlimitedPlaceholder')}
                    value={form.maxUsesPerParty}
                    onChange={(e) => setForm((prev) => ({ ...prev, maxUsesPerParty: e.target.value }))}
                  />
                )}
              </Field>
            </div>
            {editing && editing.redemptionCount > 0 && (
              <p className="text-xs text-muted-foreground">{t('inUseEditHint')}</p>
            )}
            {formError && <ErrorText>{formError}</ErrorText>}
            {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}
            <DialogFooter>
              <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={() => setDialogOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" className={PHONE_TARGET} loading={saving} data-testid="promo-form-submit">
                {editing ? t('saveEdit') : t('saveCreate')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={detailId !== null} onOpenChange={(open) => !open && setDetailId(null)}>
        <DialogContent closeLabel={tCommon('close')} className="max-h-[85dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {detailQuery.data ? `${detailQuery.data.code} - ${detailQuery.data.name}` : t('history')}
            </DialogTitle>
            <DialogDescription>{t('historyDescription')}</DialogDescription>
          </DialogHeader>
          {detailQuery.isPending ? (
            <TableSkeleton columns={4} />
          ) : detailQuery.error ? (
            <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
          ) : detailQuery.data ? (
            detailQuery.data.recentRedemptions.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('historyEmpty')}</p>
            ) : (
              <ul className="space-y-2 text-sm" data-testid="promo-redemption-list">
                {detailQuery.data.recentRedemptions.map((item) => (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={item.status === 'applied' ? 'success' : 'outline'}>
                          {t(`redemptionStatus.${item.status}`)}
                        </Badge>
                        <span className="font-medium text-foreground">
                          {t(`targetKind.${item.targetKind}`)}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {formatDate(item.appliedAt.slice(0, 10), locale)}
                      </p>
                    </div>
                    <MoneyText className="font-medium text-foreground">
                      -{formatMoney(item.discountAmount, locale, item.currency)}
                    </MoneyText>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
