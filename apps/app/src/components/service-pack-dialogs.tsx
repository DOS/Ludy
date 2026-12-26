// SPDX-License-Identifier: AGPL-3.0-only
// Dialogs for Prepaid Service Packages and Session Credit Packs (#12506, Wave G2):
// - GrantServicePackDialog: grant a pack from a template or custom definition (from Contact, Sales Order, or Packs tab).
// - ServicePackLedgerDialog: inspect append-only session credit ledger, undo a redeem entry, adjust credits, or cancel pack.
// - ServicePackRenewalDialog: draft (AI-assisted or 100% deterministic AI-off fallback) and send renewal reminder + optional quote.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  SERVICE_PACK_MAX_SESSIONS,
  SERVICE_PACK_MAX_VALIDITY_DAYS,
  SERVICE_PACK_NAME_MAX,
  SERVICE_PACK_NOTES_MAX,
  type CustomerServicePackView,
  type ServicePackRenewalDraftResult,
  type ServicePackTemplateView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { DataTable, Empty, ErrorText, Field, LoadError, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatDateTime, formatMoney } from '../lib/format.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function invalidateServicePacks(partyId?: string | null): void {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.servicePacks.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
  if (partyId) {
    void queryClient.invalidateQueries({
      queryKey: orpc.crm.contacts.get.queryOptions({ input: { partyId } }).queryKey,
    });
  }
}

function cleanDecimalInput(raw: string): string | null {
  return parseMoneyInput(raw);
}

function cleanPositiveInt(raw: string, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 1 && parsed <= max ? parsed : null;
}

export function GrantServicePackDialog({
  open,
  onOpenChange,
  partyId,
  partyName,
  salesOrderId,
  orderNumber,
  quoteId,
  baseCurrency = 'VND',
  onGranted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  partyId: string;
  partyName?: string | null | undefined;
  salesOrderId?: string | null | undefined;
  orderNumber?: string | null | undefined;
  quoteId?: string | null | undefined;
  baseCurrency?: string | undefined;
  onGranted?: (() => void) | undefined;
}) {
  const t = useTranslations('servicePacks');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const templatesQuery = useQuery({
    ...orpc.crm.servicePacks.listTemplates.queryOptions({ input: { activeOnly: true } }),
    enabled: open,
  });
  const templates = templatesQuery.data?.templates ?? [];
  const currencyOptions = useMemo(() => {
    const keys = Object.keys(CURRENCY_MINOR_UNITS);
    return keys.includes(baseCurrency) ? keys : [baseCurrency, ...keys];
  }, [baseCurrency]);

  const [templateId, setTemplateId] = useState<string>('');
  const [name, setName] = useState('');
  const [totalSessions, setTotalSessions] = useState('10');
  const [price, setPrice] = useState('0');
  const [currency, setCurrency] = useState(baseCurrency);
  const [validityDays, setValidityDays] = useState('90');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTemplateId('');
    setName('');
    setTotalSessions('10');
    setPrice('0');
    setCurrency(baseCurrency);
    setValidityDays('90');
    setNotes('');
    setFormError(null);
  }, [open, baseCurrency, partyId, salesOrderId]);

  const applyTemplate = (selectedId: string, list: readonly ServicePackTemplateView[]) => {
    setTemplateId(selectedId);
    const tpl = list.find((item) => item.id === selectedId);
    if (!tpl) return;
    setName(tpl.name);
    setTotalSessions(String(tpl.totalSessions));
    setPrice(tpl.price);
    setCurrency(tpl.currency);
    setValidityDays(tpl.validityDays !== null ? String(tpl.validityDays) : '');
  };

  const grantMutation = useMutation({
    mutationFn: () => {
      const trimmedName = name.trim();
      const parsedSessions = cleanPositiveInt(totalSessions, SERVICE_PACK_MAX_SESSIONS);
      const parsedPrice = cleanDecimalInput(price);
      const parsedValidity = validityDays.trim() === '' ? null : cleanPositiveInt(validityDays, SERVICE_PACK_MAX_VALIDITY_DAYS);
      if (!templateId && !trimmedName) {
        throw new Error(t('validation.nameRequired'));
      }
      if (!templateId && parsedSessions === null) {
        throw new Error(t('validation.sessionsInvalid'));
      }
      if (price.trim() !== '' && parsedPrice === null) {
        throw new Error(t('validation.priceInvalid'));
      }
      if (validityDays.trim() !== '' && parsedValidity === null) {
        throw new Error(t('validation.validityInvalid'));
      }
      return client.crm.servicePacks.grant({
        partyId,
        ...(templateId ? { templateId } : {}),
        ...(salesOrderId ? { salesOrderId } : {}),
        ...(quoteId ? { quoteId } : {}),
        ...(trimmedName ? { name: trimmedName } : {}),
        ...(parsedSessions !== null ? { totalSessions: parsedSessions } : {}),
        ...(parsedPrice !== null ? { price: parsedPrice } : {}),
        currency,
        validityDays: parsedValidity,
        ...(notes.trim() ? { notes: notes.trim() } : { notes: null }),
      });
    },
    onSuccess: () => {
      invalidateServicePacks(partyId);
      toast(t('toast.granted'), 'success');
      onOpenChange(false);
      onGranted?.();
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    grantMutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tCommon('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('grantDialog.title')}</DialogTitle>
          <DialogDescription>
            {orderNumber
              ? t('grantDialog.descWithOrder', {
                  customer: partyName || t('unknownCustomer'),
                  order: orderNumber,
                })
              : t('grantDialog.desc', { customer: partyName || t('unknownCustomer') })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3" data-testid="grant-service-pack-form">
          <Field label={t('grantDialog.templateLabel')}>
            {(c) => (
              <NativeSelect
                {...c}
                className="w-full"
                value={templateId}
                onChange={(e) => applyTemplate(e.target.value, templates)}
                data-testid="grant-pack-template-select"
              >
                <NativeSelectOption value="">{t('grantDialog.customOption')}</NativeSelectOption>
                {templates.map((tpl) => (
                  <NativeSelectOption key={tpl.id} value={tpl.id}>
                    {`${tpl.name} (${tpl.totalSessions} ${t('sessionsUnit')} · ${formatMoney(tpl.price, locale, tpl.currency)})`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          <Field label={t('fields.name')}>
            {(c) => (
              <Input
                {...c}
                required={!templateId}
                maxLength={SERVICE_PACK_NAME_MAX}
                placeholder={t('fields.namePlaceholder')}
                value={name}
                onChange={(e) => setName(e.target.value)}
                data-testid="grant-pack-name-input"
              />
            )}
          </Field>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={t('fields.totalSessions')}>
              {(c) => (
                <Input
                  {...c}
                  required={!templateId}
                  inputMode="numeric"
                  value={totalSessions}
                  onChange={(e) => setTotalSessions(e.target.value)}
                  data-testid="grant-pack-sessions-input"
                />
              )}
            </Field>
            <Field label={t('fields.price')}>
              {(c) => (
                <Input
                  {...c}
                  inputMode="decimal"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  data-testid="grant-pack-price-input"
                />
              )}
            </Field>
            <Field label={t('fields.currency')}>
              {(c) => (
                <NativeSelect
                  {...c}
                  className="w-full"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  data-testid="grant-pack-currency-select"
                >
                  {currencyOptions.map((cur) => (
                    <NativeSelectOption key={cur} value={cur}>
                      {cur}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          </div>

          <Field label={t('fields.validityDays')} hint={t('fields.validityHint')}>
            {(c) => (
              <Input
                {...c}
                inputMode="numeric"
                placeholder={t('fields.validityPlaceholder')}
                value={validityDays}
                onChange={(e) => setValidityDays(e.target.value)}
                data-testid="grant-pack-validity-input"
              />
            )}
          </Field>

          <Field label={t('fields.notes')} hint={t('fields.notesInternalHint')}>
            {(c) => (
              <Textarea
                {...c}
                rows={2}
                maxLength={SERVICE_PACK_NOTES_MAX}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                data-testid="grant-pack-notes-input"
              />
            )}
          </Field>

          {formError && <ErrorText>{formError}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => onOpenChange(false)}
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="submit"
              className={PHONE_TARGET}
              loading={grantMutation.isPending}
              disabled={grantMutation.isPending}
              data-testid="grant-pack-submit"
            >
              {t('grantDialog.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ServicePackLedgerDialog({
  packId,
  canEdit,
  canManage = false,
  onClose,
}: {
  packId: string | null;
  canEdit: boolean;
  canManage?: boolean | undefined;
  onClose: () => void;
}) {
  const t = useTranslations('servicePacks');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [adjustDelta, setAdjustDelta] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);

  const detailQuery = useQuery({
    ...orpc.crm.servicePacks.get.queryOptions({ input: { packId: packId ?? '' } }),
    enabled: packId !== null,
  });

  const detail = detailQuery.data ?? null;
  const pack = detail?.pack ?? null;

  const undoMutation = useMutation({
    mutationFn: (ledgerEntryId: string) =>
      client.crm.servicePacks.undo({ packId: packId as string, ledgerEntryId }),
    onSuccess: () => {
      setActionError(null);
      invalidateServicePacks(pack?.partyId);
      void detailQuery.refetch();
      toast(t('toast.undone'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const adjustMutation = useMutation({
    mutationFn: () => {
      const trimmed = adjustDelta.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        throw new Error(t('validation.adjustInvalid'));
      }
      const delta = Number.parseInt(trimmed, 10);
      if (delta === 0 || Math.abs(delta) > SERVICE_PACK_MAX_SESSIONS) {
        throw new Error(t('validation.adjustInvalid'));
      }
      return client.crm.servicePacks.adjust({ packId: packId as string, delta });
    },
    onSuccess: () => {
      setAdjustDelta('');
      setActionError(null);
      invalidateServicePacks(pack?.partyId);
      void detailQuery.refetch();
      toast(t('toast.adjusted'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const cancelMutation = useMutation({
    mutationFn: () => client.crm.servicePacks.cancel({ packId: packId as string }),
    onSuccess: () => {
      setCancelConfirmOpen(false);
      setActionError(null);
      invalidateServicePacks(pack?.partyId);
      void detailQuery.refetch();
      toast(t('toast.cancelled'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  return (
    <>
      <Dialog open={packId !== null} onOpenChange={(next) => !next && onClose()}>
        <DialogContent closeLabel={tCommon('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{pack ? pack.name : t('ledgerDialog.title')}</DialogTitle>
            <DialogDescription>
              {pack
                ? t('ledgerDialog.summary', {
                    remaining: String(pack.remainingSessions),
                    total: String(pack.totalSessions),
                    expiry: pack.expiresAt ? formatDate(pack.expiresAt, locale) : t('noExpiry'),
                  })
                : t('ledgerDialog.subtitle')}
            </DialogDescription>
          </DialogHeader>

          {detailQuery.isLoading ? (
            <TableSkeleton columns={4} rows={3} />
          ) : detailQuery.error ? (
            <LoadError error={detailQuery.error} refetch={detailQuery.refetch} isFetching={detailQuery.isFetching} />
          ) : !detail || !pack ? null : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3 text-sm">
                <div className="space-y-0.5">
                  <p className="font-medium text-foreground">
                    {pack.partyName || t('unknownCustomer')}
                  </p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {formatMoney(pack.price, locale, pack.currency)} · {t('grantedOn', { date: formatDate(pack.grantedAt, locale) })}
                  </p>
                </div>
                <Badge
                  variant={
                    pack.effectiveStatus === 'active'
                      ? 'success'
                      : pack.effectiveStatus === 'cancelled'
                        ? 'destructive'
                        : 'warning'
                  }
                >
                  {t(`status.${pack.effectiveStatus}`)}
                </Badge>
              </div>

              {pack.notes && (
                <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">
                  {pack.notes}
                </p>
              )}

              {canManage && pack.effectiveStatus !== 'cancelled' && (
                <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-border p-3">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      setActionError(null);
                      adjustMutation.mutate();
                    }}
                    className="flex flex-wrap items-end gap-2"
                  >
                    <Field label={t('ledgerDialog.adjustLabel')}>
                      {(c) => (
                        <Input
                          {...c}
                          className="w-28"
                          inputMode="text"
                          placeholder="+1 / -1"
                          value={adjustDelta}
                          onChange={(e) => setAdjustDelta(e.target.value)}
                          data-testid="service-pack-adjust-input"
                        />
                      )}
                    </Field>
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={adjustMutation.isPending}
                      disabled={adjustMutation.isPending || adjustDelta.trim() === ''}
                      data-testid="service-pack-adjust-submit"
                    >
                      {t('ledgerDialog.adjustSubmit')}
                    </Button>
                  </form>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className={PHONE_TARGET}
                    onClick={() => setCancelConfirmOpen(true)}
                    data-testid="service-pack-cancel-btn"
                  >
                    {t('ledgerDialog.cancelPack')}
                  </Button>
                </div>
              )}

              {actionError && <ErrorText>{actionError}</ErrorText>}

              {detail.ledger.length === 0 ? (
                <Empty title={t('ledgerDialog.empty')} />
              ) : (
                <DataTable
                  head={[
                    t('ledgerDialog.colTime'),
                    t('ledgerDialog.colKind'),
                    t('ledgerDialog.colDelta'),
                    t('ledgerDialog.colBalance'),
                    t('ledgerDialog.colActions'),
                  ]}
                >
                  {detail.ledger.map((entry) => {
                    const canUndo =
                      canEdit &&
                      pack.effectiveStatus !== 'cancelled' &&
                      entry.entryKind === 'redeem' &&
                      entry.reversedByEntryId === null;
                    return (
                      <TableRow key={entry.id} data-testid="service-pack-ledger-row">
                        <TableCell className="text-xs tabular-nums text-muted-foreground">
                          {formatDateTime(entry.occurredAt, locale)}
                        </TableCell>
                        <TableCell className="text-sm">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={entry.entryKind === 'redeem' ? 'secondary' : entry.entryKind === 'undo' ? 'warning' : 'outline'}>
                              {t(`entryKind.${entry.entryKind}`)}
                            </Badge>
                            {entry.reasonCode && (
                              <span className="text-xs text-muted-foreground">
                                {t(`reasonCode.${entry.reasonCode}`)}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-sm font-medium tabular-nums">
                          {entry.delta > 0 ? `+${entry.delta}` : String(entry.delta)}
                        </TableCell>
                        <TableCell className="text-sm tabular-nums">{entry.balanceAfter}</TableCell>
                        <TableCell className="text-sm">
                          {canUndo ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              loading={undoMutation.isPending}
                              disabled={undoMutation.isPending}
                              onClick={() => undoMutation.mutate(entry.id)}
                              data-testid="service-pack-ledger-undo"
                            >
                              {t('actions.undo')}
                            </Button>
                          ) : entry.reversedByEntryId ? (
                            <span className="text-xs text-muted-foreground">{t('ledgerDialog.reversed')}</span>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
              )}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
              {tCommon('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {cancelConfirmOpen && (
        <ConfirmDialog
          open={cancelConfirmOpen}
          onOpenChange={setCancelConfirmOpen}
          title={t('cancelConfirm.title')}
          description={t('cancelConfirm.description', { name: pack?.name ?? '' })}
          confirm={t('cancelConfirm.confirm')}
          destructive
          disabled={cancelMutation.isPending}
          onConfirm={() => cancelMutation.mutate()}
        />
      )}
    </>
  );
}

export function ServicePackRenewalDialog({
  pack,
  onClose,
}: {
  pack: CustomerServicePackView | null;
  onClose: () => void;
}) {
  const t = useTranslations('servicePacks');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [createQuote, setCreateQuote] = useState(false);
  const [draftMeta, setDraftMeta] = useState<ServicePackRenewalDraftResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activePackIdRef = useRef<string | null>(pack?.id ?? null);
  const draftSeqRef = useRef(0);
  activePackIdRef.current = pack?.id ?? null;

  const draftMutation = useMutation({
    mutationFn: async ({ packId, seq }: { packId: string; seq: number }) => {
      const res = await client.crm.servicePacks.draftRenewal({
        packId,
        locale: locale.startsWith('en') ? 'en' : 'vi',
      });
      return { res, seq };
    },
    onSuccess: ({ res, seq }) => {
      if (seq !== draftSeqRef.current || res.packId !== activePackIdRef.current) return;
      setDraftMeta(res);
      setSubject(res.subject);
      setBody(res.body);
      setError(null);
    },
    onError: (err, vars) => {
      if (vars.seq !== draftSeqRef.current || vars.packId !== activePackIdRef.current) return;
      setError(errorMessage(err));
    },
  });

  const requestDraft = (packId: string) => {
    draftSeqRef.current += 1;
    const seq = draftSeqRef.current;
    setSubject('');
    setBody('');
    setDraftMeta(null);
    setError(null);
    draftMutation.mutate({ packId, seq });
  };

  useEffect(() => {
    draftSeqRef.current += 1;
    setSubject('');
    setBody('');
    setCreateQuote(false);
    setDraftMeta(null);
    setError(null);
    if (!pack) return;
    const seq = draftSeqRef.current;
    draftMutation.mutate({ packId: pack.id, seq });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pack?.id]);

  const sendMutation = useMutation({
    mutationFn: () => {
      if (!pack) throw new Error(t('validation.packRequired'));
      return client.crm.servicePacks.sendRenewal({
        packId: pack.id,
        ...(subject.trim() ? { subject: subject.trim() } : {}),
        ...(body.trim() ? { body: body.trim() } : {}),
        createQuote,
      });
    },
    onSuccess: (res) => {
      invalidateServicePacks(pack?.partyId);
      toast(res.quoteId ? t('toast.renewalSentWithQuote') : t('toast.renewalSent'), 'success');
      onClose();
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!pack || draftMutation.isPending) return;
    if (draftMeta !== null && draftMeta.packId !== pack.id) return;
    setError(null);
    sendMutation.mutate();
  };

  return (
    <Dialog open={pack !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent closeLabel={tCommon('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('renewalDialog.title')}</DialogTitle>
          <DialogDescription>
            {pack
              ? t('renewalDialog.desc', {
                  customer: pack.partyName || t('unknownCustomer'),
                  pack: pack.name,
                  remaining: String(pack.remainingSessions),
                  total: String(pack.totalSessions),
                })
              : ''}
          </DialogDescription>
        </DialogHeader>

        {pack && (
          <form onSubmit={handleSubmit} className="space-y-3" data-testid="service-pack-renewal-form">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                {t('renewalDialog.recipient', { email: pack.partyEmail || t('renewalDialog.missingEmail') })}
              </span>
              {draftMeta && (
                <Badge variant={draftMeta.tainted ? 'proposal' : 'outline'}>
                  {draftMeta.ai === 'used' ? t('renewalDialog.sourceAi') : t('renewalDialog.sourceDeterministic')}
                </Badge>
              )}
            </div>

            {draftMeta?.tainted && (
              <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                {t('renewalDialog.taintedNotice')}
              </p>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={draftMutation.isPending}
                disabled={draftMutation.isPending}
                onClick={() => requestDraft(pack.id)}
                data-testid="service-pack-redraft-btn"
              >
                {t('renewalDialog.regenerateDraft')}
              </Button>
            </div>

            <Field label={t('renewalDialog.subjectLabel')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  maxLength={200}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  data-testid="service-pack-renewal-subject"
                />
              )}
            </Field>

            <Field label={t('renewalDialog.bodyLabel')}>
              {(c) => (
                <Textarea
                  {...c}
                  required
                  rows={6}
                  maxLength={2000}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  data-testid="service-pack-renewal-body"
                />
              )}
            </Field>

            <label className="flex items-center gap-2 text-sm text-foreground">
              <Checkbox
                checked={createQuote}
                onCheckedChange={(checked) => setCreateQuote(checked === true)}
                data-testid="service-pack-renewal-create-quote"
              />
              <span>{t('renewalDialog.createQuoteLabel')}</span>
            </label>

            {error && <ErrorText>{error}</ErrorText>}

            <DialogFooter>
              <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
                {tCommon('cancel')}
              </Button>
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={sendMutation.isPending}
                disabled={
                  sendMutation.isPending ||
                  draftMutation.isPending ||
                  !pack.partyEmail ||
                  !subject.trim() ||
                  !body.trim() ||
                  (draftMeta !== null && draftMeta.packId !== pack.id)
                }
                data-testid="service-pack-renewal-send"
              >
                {t('renewalDialog.submit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
