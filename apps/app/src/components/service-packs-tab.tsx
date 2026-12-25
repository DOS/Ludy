// SPDX-License-Identifier: AGPL-3.0-only
// Prepaid Service Packages and Session Credit Packs tab in CRM Deals workspace (#12506, Wave G2).
// Works 100% with AI off ("Sắp hết buổi / sắp hết hạn" attention view) and zero setup; viewers are read-only;
// editors manage package templates, check in / undo session credits, inspect append-only ledgers, and send
// grounded renewal reminders + optional quotes. Strictly zero coworker chat buttons or drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  SERVICE_PACK_MAX_SESSIONS,
  SERVICE_PACK_MAX_VALIDITY_DAYS,
  SERVICE_PACK_NAME_MAX,
  type CustomerServicePackView,
  type ServicePackListFilter,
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
import {
  ServicePackLedgerDialog,
  ServicePackRenewalDialog,
  invalidateServicePacks,
} from './service-pack-dialogs.tsx';
import { DataTable, Empty, ErrorText, Field, LoadError, MoneyText, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

interface TemplateFormState {
  name: string;
  totalSessions: string;
  price: string;
  currency: string;
  validityDays: string;
  eligibleEventTypeIds: string[];
}

function emptyTemplateForm(baseCurrency: string): TemplateFormState {
  return {
    name: '',
    totalSessions: '10',
    price: '0',
    currency: baseCurrency,
    validityDays: '90',
    eligibleEventTypeIds: [],
  };
}

function formFromTemplate(tpl: ServicePackTemplateView): TemplateFormState {
  return {
    name: tpl.name,
    totalSessions: String(tpl.totalSessions),
    price: tpl.price,
    currency: tpl.currency,
    validityDays: tpl.validityDays !== null ? String(tpl.validityDays) : '',
    eligibleEventTypeIds: [...tpl.eligibleEventTypeIds],
  };
}

function cleanDecimal(raw: string): string | null {
  return parseMoneyInput(raw);
}

function cleanPositiveInt(raw: string, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 1 && parsed <= max ? parsed : null;
}

export function ServicePacksTab({
  slug,
  canEdit,
  canManage = false,
  baseCurrency,
}: {
  slug: string;
  canEdit: boolean;
  canManage?: boolean | undefined;
  baseCurrency: string;
}) {
  const t = useTranslations('servicePacks');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [packFilter, setPackFilter] = useState<ServicePackListFilter>('attention');
  const [ledgerPackId, setLedgerPackId] = useState<string | null>(null);
  const [renewalPack, setRenewalPack] = useState<CustomerServicePackView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [tplDialogOpen, setTplDialogOpen] = useState(false);
  const [editingTpl, setEditingTpl] = useState<ServicePackTemplateView | null>(null);
  const [tplForm, setTplForm] = useState<TemplateFormState>(() => emptyTemplateForm(baseCurrency));
  const [tplError, setTplError] = useState<string | null>(null);

  const packsQuery = useQuery(
    orpc.crm.servicePacks.list.queryOptions({ input: { filter: packFilter } }),
  );
  const templatesQuery = useQuery(
    orpc.crm.servicePacks.listTemplates.queryOptions({ input: {} }),
  );
  const eventTypesQuery = useQuery({
    ...orpc.crm.eventTypes.list.queryOptions(),
    enabled: tplDialogOpen,
  });

  const currencyOptions = useMemo(() => {
    const keys = Object.keys(CURRENCY_MINOR_UNITS);
    return keys.includes(baseCurrency) ? keys : [baseCurrency, ...keys];
  }, [baseCurrency]);

  const redeemMutation = useMutation({
    mutationFn: (pack: CustomerServicePackView) =>
      client.crm.servicePacks.redeem({ packId: pack.id, count: 1, reasonCode: 'staff_checkin' }),
    onSuccess: (_res, pack) => {
      setActionError(null);
      invalidateServicePacks(pack.partyId);
      toast(t('toast.redeemed'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const undoMutation = useMutation({
    mutationFn: ({ pack, ledgerEntryId }: { pack: CustomerServicePackView; ledgerEntryId: string }) =>
      client.crm.servicePacks.undo({ packId: pack.id, ledgerEntryId }),
    onSuccess: (_res, { pack }) => {
      setActionError(null);
      invalidateServicePacks(pack.partyId);
      toast(t('toast.undone'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const saveTemplateMutation = useMutation({
    mutationFn: () => {
      const name = tplForm.name.trim();
      const totalSessions = cleanPositiveInt(tplForm.totalSessions, SERVICE_PACK_MAX_SESSIONS);
      const price = cleanDecimal(tplForm.price);
      const validityDays =
        tplForm.validityDays.trim() === ''
          ? null
          : cleanPositiveInt(tplForm.validityDays, SERVICE_PACK_MAX_VALIDITY_DAYS);
      if (!name) throw new Error(t('validation.nameRequired'));
      if (totalSessions === null) throw new Error(t('validation.sessionsInvalid'));
      if (price === null) throw new Error(t('validation.priceInvalid'));
      if (tplForm.validityDays.trim() !== '' && validityDays === null) {
        throw new Error(t('validation.validityInvalid'));
      }
      if (editingTpl) {
        return client.crm.servicePacks.updateTemplate({
          templateId: editingTpl.id,
          name,
          totalSessions,
          price,
          currency: tplForm.currency,
          validityDays,
          eligibleEventTypeIds: tplForm.eligibleEventTypeIds,
        });
      }
      return client.crm.servicePacks.createTemplate({
        name,
        totalSessions,
        price,
        currency: tplForm.currency,
        validityDays,
        eligibleEventTypeIds: tplForm.eligibleEventTypeIds,
      });
    },
    onSuccess: () => {
      setTplDialogOpen(false);
      setEditingTpl(null);
      setTplError(null);
      invalidateServicePacks();
      toast(editingTpl ? t('toast.templateUpdated') : t('toast.templateCreated'), 'success');
    },
    onError: (err) => setTplError(errorMessage(err)),
  });

  const toggleTemplateMutation = useMutation({
    mutationFn: (tpl: ServicePackTemplateView) =>
      client.crm.servicePacks.toggleTemplate({ templateId: tpl.id, active: !tpl.active }),
    onSuccess: () => {
      invalidateServicePacks();
      toast(t('toast.templateToggled'), 'success');
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const openCreateTemplate = () => {
    setEditingTpl(null);
    setTplForm(emptyTemplateForm(baseCurrency));
    setTplError(null);
    setTplDialogOpen(true);
  };

  const openEditTemplate = (tpl: ServicePackTemplateView) => {
    setEditingTpl(tpl);
    setTplForm(formFromTemplate(tpl));
    setTplError(null);
    setTplDialogOpen(true);
  };

  const toggleEventType = (id: string, checked: boolean) => {
    setTplForm((prev) => ({
      ...prev,
      eligibleEventTypeIds: checked
        ? prev.eligibleEventTypeIds.includes(id)
          ? prev.eligibleEventTypeIds
          : [...prev.eligibleEventTypeIds, id]
        : prev.eligibleEventTypeIds.filter((item) => item !== id),
    }));
  };

  const handleSaveTemplate = (e: FormEvent) => {
    e.preventDefault();
    setTplError(null);
    saveTemplateMutation.mutate();
  };

  const packs = packsQuery.data?.packs ?? [];
  const attentionCount = packsQuery.data?.attentionCount ?? 0;
  const templates = templatesQuery.data?.templates ?? [];
  const eventTypes = eventTypesQuery.data ?? [];

  return (
    <div className="space-y-6" data-testid="service-packs-tab">
      <section className="space-y-3" aria-labelledby="service-packs-customer-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="service-packs-customer-heading" className="text-base font-semibold text-foreground">
              {t('workspace.packsTitle')}
            </h2>
            <p className="text-xs text-muted-foreground">{t('workspace.packsSubtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workspace.filterLabel')}>
            {(['attention', 'active', 'all'] as const).map((filterKey) => (
              <Button
                key={filterKey}
                type="button"
                size="sm"
                variant={packFilter === filterKey ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={packFilter === filterKey}
                onClick={() => setPackFilter(filterKey)}
                data-testid={`service-packs-filter-${filterKey}`}
              >
                {filterKey === 'attention' && attentionCount > 0
                  ? t('workspace.filterAttentionCount', { count: String(attentionCount) })
                  : t(`workspace.filter.${filterKey}`)}
              </Button>
            ))}
          </div>
        </div>

        {actionError && <ErrorText>{actionError}</ErrorText>}

        {packsQuery.isLoading ? (
          <TableSkeleton columns={5} rows={3} />
        ) : packsQuery.error ? (
          <LoadError error={packsQuery.error} refetch={packsQuery.refetch} isFetching={packsQuery.isFetching} />
        ) : packs.length === 0 ? (
          <Empty
            title={packFilter === 'attention' ? t('workspace.emptyAttention') : t('workspace.emptyPacks')}
            hint={t('workspace.emptyPacksHint')}
          />
        ) : (
          <DataTable
            head={[
              t('workspace.colCustomer'),
              t('workspace.colPack'),
              t('workspace.colBalance'),
              t('workspace.colExpiry'),
              t('workspace.colActions'),
            ]}
          >
            {packs.map((pack) => (
              <TableRow key={pack.id} data-testid="service-pack-row">
                <TableCell className="text-sm">
                  {pack.partyKind === 'organization' ? (
                    <Link
                      to="/$slug/companies/$companyId"
                      params={{ slug, companyId: pack.partyId }}
                      className={`inline-flex items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                    >
                      {pack.partyName || t('unknownCustomer')}
                    </Link>
                  ) : (
                    <Link
                      to="/$slug/contacts/$contactId"
                      params={{ slug, contactId: pack.partyId }}
                      className={`inline-flex items-center rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
                    >
                      {pack.partyName || t('unknownCustomer')}
                    </Link>
                  )}
                  {pack.partyEmail && (
                    <p className="text-xs text-muted-foreground">{pack.partyEmail}</p>
                  )}
                </TableCell>
                <TableCell className="text-sm">
                  <p className="font-medium text-foreground">{pack.name}</p>
                  <div className="mt-1 flex flex-wrap gap-1">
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
                    {pack.attentionReason && (
                      <Badge variant="warning">{t(`attention.${pack.attentionReason}`)}</Badge>
                    )}
                  </div>
                </TableCell>
                <TableCell className="text-sm font-medium tabular-nums">
                  {t('remainingOfTotal', {
                    remaining: String(pack.remainingSessions),
                    total: String(pack.totalSessions),
                  })}
                </TableCell>
                <TableCell className="text-sm tabular-nums text-muted-foreground">
                  {pack.expiresAt ? formatDate(pack.expiresAt, locale) : t('noExpiry')}
                </TableCell>
                <TableCell className="text-sm">
                  <div className="flex flex-wrap items-center gap-1">
                    {canEdit && pack.effectiveStatus === 'active' && pack.remainingSessions > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={redeemMutation.isPending}
                        disabled={redeemMutation.isPending}
                        onClick={() => redeemMutation.mutate(pack)}
                        data-testid="service-pack-row-checkin"
                      >
                        {t('actions.checkIn')}
                      </Button>
                    )}
                    {canEdit && pack.latestReversibleRedeemId && pack.effectiveStatus !== 'cancelled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={undoMutation.isPending}
                        disabled={undoMutation.isPending}
                        onClick={() =>
                          undoMutation.mutate({
                            pack,
                            ledgerEntryId: pack.latestReversibleRedeemId as string,
                          })
                        }
                        data-testid="service-pack-row-undo"
                      >
                        {t('actions.undo')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setLedgerPackId(pack.id)}
                      data-testid="service-pack-row-history"
                    >
                      {t('actions.history')}
                    </Button>
                    {canEdit && pack.effectiveStatus !== 'cancelled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() => setRenewalPack(pack)}
                        data-testid="service-pack-row-renew"
                      >
                        {t('actions.sendRenewal')}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </section>

      <section className="space-y-3 border-t border-border pt-6" aria-labelledby="service-packs-templates-heading">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="service-packs-templates-heading" className="text-base font-semibold text-foreground">
              {t('templates.title')}
            </h2>
            <p className="text-xs text-muted-foreground">{t('templates.subtitle')}</p>
          </div>
          {canEdit && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={openCreateTemplate}
              data-testid="service-pack-template-create-btn"
            >
              {t('templates.createButton')}
            </Button>
          )}
        </div>

        {templatesQuery.isLoading ? (
          <TableSkeleton columns={5} rows={2} />
        ) : templatesQuery.error ? (
          <LoadError
            error={templatesQuery.error}
            refetch={templatesQuery.refetch}
            isFetching={templatesQuery.isFetching}
          />
        ) : templates.length === 0 ? (
          <Empty title={t('templates.empty')} hint={t('templates.emptyHint')} />
        ) : (
          <DataTable
            head={[
              t('templates.colName'),
              t('templates.colSessions'),
              t('templates.colPrice'),
              t('templates.colValidity'),
              t('templates.colStatus'),
            ]}
          >
            {templates.map((tpl) => (
              <TableRow key={tpl.id} data-testid="service-pack-template-row">
                <TableCell className="text-sm font-medium text-foreground">{tpl.name}</TableCell>
                <TableCell className="text-sm tabular-nums">
                  {t('templates.sessionsValue', { count: String(tpl.totalSessions) })}
                </TableCell>
                <TableCell className="text-sm">
                  <MoneyText>{formatMoney(tpl.price, locale, tpl.currency)}</MoneyText>
                </TableCell>
                <TableCell className="text-sm tabular-nums text-muted-foreground">
                  {tpl.validityDays !== null
                    ? t('templates.validityDaysValue', { days: String(tpl.validityDays) })
                    : t('noExpiry')}
                </TableCell>
                <TableCell className="text-sm">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={tpl.active ? 'success' : 'outline'}>
                      {tpl.active ? t('templates.active') : t('templates.inactive')}
                    </Badge>
                    {canEdit && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => openEditTemplate(tpl)}
                          data-testid="service-pack-template-edit"
                        >
                          {t('templates.edit')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          loading={toggleTemplateMutation.isPending}
                          disabled={toggleTemplateMutation.isPending}
                          onClick={() => toggleTemplateMutation.mutate(tpl)}
                          data-testid="service-pack-template-toggle"
                        >
                          {tpl.active ? t('templates.deactivate') : t('templates.activate')}
                        </Button>
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </section>

      <Dialog open={tplDialogOpen} onOpenChange={setTplDialogOpen}>
        <DialogContent closeLabel={tCommon('close')} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingTpl ? t('templates.editTitle') : t('templates.createTitle')}
            </DialogTitle>
            <DialogDescription>{t('templates.dialogDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveTemplate} className="space-y-3" data-testid="service-pack-template-form">
            <Field label={t('fields.name')}>
              {(c) => (
                <Input
                  {...c}
                  required
                  maxLength={SERVICE_PACK_NAME_MAX}
                  placeholder={t('fields.namePlaceholder')}
                  value={tplForm.name}
                  onChange={(e) => setTplForm((prev) => ({ ...prev, name: e.target.value }))}
                  data-testid="template-field-name"
                />
              )}
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label={t('fields.totalSessions')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    inputMode="numeric"
                    value={tplForm.totalSessions}
                    onChange={(e) => setTplForm((prev) => ({ ...prev, totalSessions: e.target.value }))}
                    data-testid="template-field-sessions"
                  />
                )}
              </Field>
              <Field label={t('fields.price')}>
                {(c) => (
                  <Input
                    {...c}
                    required
                    inputMode="decimal"
                    value={tplForm.price}
                    onChange={(e) => setTplForm((prev) => ({ ...prev, price: e.target.value }))}
                    data-testid="template-field-price"
                  />
                )}
              </Field>
              <Field label={t('fields.currency')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="w-full"
                    value={tplForm.currency}
                    onChange={(e) => setTplForm((prev) => ({ ...prev, currency: e.target.value }))}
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
                  value={tplForm.validityDays}
                  onChange={(e) => setTplForm((prev) => ({ ...prev, validityDays: e.target.value }))}
                  data-testid="template-field-validity"
                />
              )}
            </Field>
            {eventTypes.length > 0 && (
              <fieldset className="space-y-2 rounded-lg border border-border p-3">
                <legend className="px-1 text-xs font-medium text-foreground">
                  {t('templates.eligibleEventTypes')}
                </legend>
                <p className="text-xs text-muted-foreground">{t('templates.eligibleEventTypesHint')}</p>
                <div className="space-y-1.5">
                  {eventTypes.map((et) => (
                    <label key={et.id} className="flex items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        checked={tplForm.eligibleEventTypeIds.includes(et.id)}
                        onCheckedChange={(checked) => toggleEventType(et.id, checked === true)}
                      />
                      <span>{et.title}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {tplError && <ErrorText>{tplError}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setTplDialogOpen(false)}
              >
                {tCommon('cancel')}
              </Button>
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={saveTemplateMutation.isPending}
                disabled={saveTemplateMutation.isPending}
                data-testid="template-submit"
              >
                {t('templates.save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ServicePackLedgerDialog
        packId={ledgerPackId}
        canEdit={canEdit}
        canManage={canManage}
        onClose={() => setLedgerPackId(null)}
      />

      <ServicePackRenewalDialog
        pack={renewalPack}
        onClose={() => setRenewalPack(null)}
      />
    </div>
  );
}
