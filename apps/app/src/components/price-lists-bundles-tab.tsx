// SPDX-License-Identifier: AGPL-3.0-only
// Customer-Group & Loyalty-Tier Price Lists and Multi-Line Combo Bundles management tab (#12509, Wave G5).
// Mounted in CRM Deals workspace (?tab=pricing). Works 100% with AI off and zero setup;
// owners and admins create/edit/archive price lists, item/qty-break rules, and multi-line combo bundles;
// members and viewers read only. All money/discount preview math uses Decimal (@ludy/l10n-vn).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_ITEM_BUNDLE_LINES_MAX,
  CRM_ITEM_BUNDLE_PRICING_MODES,
  CRM_PRICE_LIST_CODE_RE,
  CRM_PRICE_LIST_ITEM_PRICING_MODES,
  CRM_PRICE_LIST_ITEM_TARGET_KINDS,
  CURRENCY_MINOR_UNITS,
  QUOTE_DEFAULT_VAT,
  QUOTE_DESCRIPTION_MAX,
  QUOTE_UNIT_MAX,
  type CrmItemBundlePricingMode,
  type CrmItemBundleStatus,
  type CrmPriceListItemPricingMode,
  type CrmPriceListItemTargetKind,
  type CrmPriceListStatus,
  type ItemBundleDetail,
  type ItemBundleSummary,
  type PriceListItem,
  type PriceListSummary,
} from '@ludy/kernel-contract';
import { Decimal, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';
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
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CodeText, DataTable, Empty, ErrorText, Field, LoadError, MoneyText, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type PricingSection = 'price_lists' | 'bundles';
type StatusFilter = 'all' | CrmPriceListStatus;

const VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

interface PriceListFormState {
  code: string;
  name: string;
  description: string;
  currency: string;
  defaultDiscountPercent: string;
}

interface RuleFormState {
  itemId: string | null;
  targetKind: CrmPriceListItemTargetKind;
  stockItemId: string;
  quotePresetId: string;
  itemLabel: string;
  unit: string;
  minQuantity: string;
  pricingMode: CrmPriceListItemPricingMode;
  fixedUnitPrice: string;
  discountPercent: string;
  floorUnitPrice: string;
}

interface BundleLineDraft {
  key: number;
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
  stockItemId: string | null;
  quotePresetId: string | null;
}

interface BundleFormState {
  code: string;
  name: string;
  description: string;
  currency: string;
  pricingMode: CrmItemBundlePricingMode;
  bundlePrice: string;
  discountPercent: string;
  lines: BundleLineDraft[];
}

let bundleLineKey = 1;

function blankBundleLine(defaultVat: string): BundleLineDraft {
  return {
    key: bundleLineKey++,
    description: '',
    unit: '',
    quantity: '1',
    unitPrice: '',
    vatRate: defaultVat,
    stockItemId: null,
    quotePresetId: null,
  };
}

function emptyPriceListForm(baseCurrency: string): PriceListFormState {
  return {
    code: '',
    name: '',
    description: '',
    currency: baseCurrency,
    defaultDiscountPercent: '0',
  };
}

function emptyRuleForm(): RuleFormState {
  return {
    itemId: null,
    targetKind: 'description',
    stockItemId: '',
    quotePresetId: '',
    itemLabel: '',
    unit: '',
    minQuantity: '1',
    pricingMode: 'fixed',
    fixedUnitPrice: '',
    discountPercent: '',
    floorUnitPrice: '',
  };
}

function emptyBundleForm(baseCurrency: string, defaultVat: string): BundleFormState {
  return {
    code: '',
    name: '',
    description: '',
    currency: baseCurrency,
    pricingMode: 'fixed_bundle_price',
    bundlePrice: '',
    discountPercent: '',
    lines: [blankBundleLine(defaultVat)],
  };
}

const QUANTITY_DECIMAL = /^\d{1,14}(?:\.\d{1,6})?$/;
const PRICE_DECIMAL = /^\d{1,16}(?:\.\d{1,8})?$/;
const PRICE_INTEGER = /^\d{1,16}$/;
const PERCENT_DECIMAL = /^\d{1,3}(?:\.\d{1,4})?$/;
const GROUPED_DOT_THOUSANDS = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const GROUPED_COMMA_THOUSANDS = /^[1-9]\d{0,2}(?:,\d{3})+$/;

function isGroupedThousands(value: string): boolean {
  return GROUPED_DOT_THOUSANDS.test(value) || GROUPED_COMMA_THOUSANDS.test(value);
}

function parseQuantityInput(raw: string): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return null;
  if (isGroupedThousands(compact)) return null;
  const cleaned = compact.replace(',', '.');
  return QUANTITY_DECIMAL.test(cleaned) ? cleaned : null;
}

function parseUnitPriceInput(raw: string, minorUnits: number): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return null;
  if (minorUnits === 0) {
    const normalized = isGroupedThousands(compact) ? compact.replace(/[.,]/g, '') : compact;
    return PRICE_INTEGER.test(normalized) ? normalized : null;
  }
  if (PRICE_DECIMAL.test(compact)) return compact;
  if (GROUPED_COMMA_THOUSANDS.test(compact)) return null;
  const commaDecimal = compact.replace(',', '.');
  return PRICE_DECIMAL.test(commaDecimal) ? commaDecimal : null;
}

function parsePercentInput(raw: string): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return null;
  if (isGroupedThousands(compact)) return null;
  const cleaned = compact.replace(',', '.');
  return PERCENT_DECIMAL.test(cleaned) ? cleaned : null;
}

export function PriceListsBundlesTab({
  canManage,
  baseCurrency,
}: {
  canManage: boolean;
  baseCurrency: string;
}) {
  const t = useTranslations('deals.pricing');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();

  const [section, setSection] = useState<PricingSection>('price_lists');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');

  // Price list dialog & rule editor state.
  const [plDialogOpen, setPlDialogOpen] = useState(false);
  const [editingPl, setEditingPl] = useState<PriceListSummary | null>(null);
  const [plForm, setPlForm] = useState<PriceListFormState>(() => emptyPriceListForm(baseCurrency));
  const [plError, setPlError] = useState<string | null>(null);
  const [selectedPlId, setSelectedPlId] = useState<string | null>(null);
  const [ruleForm, setRuleForm] = useState<RuleFormState>(() => emptyRuleForm());
  const [ruleError, setRuleError] = useState<string | null>(null);

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const defaultVat = orgQuery.data?.localizationPack === 'global' ? '0%' : QUOTE_DEFAULT_VAT;

  // Combo bundle dialog state.
  const [bundleDialogOpen, setBundleDialogOpen] = useState(false);
  const [editingBundleId, setEditingBundleId] = useState<string | null>(null);
  const [bundleForm, setBundleForm] = useState<BundleFormState>(() =>
    emptyBundleForm(baseCurrency, QUOTE_DEFAULT_VAT),
  );
  const [bundleError, setBundleError] = useState<string | null>(null);

  const currencyOptions = useMemo(() => {
    const known = Object.keys(CURRENCY_MINOR_UNITS);
    return known.includes(baseCurrency) ? known : [baseCurrency, ...known];
  }, [baseCurrency]);

  const trimmedSearch = search.trim().slice(0, 64);

  const priceListsQuery = useQuery({
    ...orpc.crm.priceLists.list.queryOptions({
      input: {
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
        limit: 100,
      },
    }),
    enabled: section === 'price_lists',
  });

  const priceListDetailQuery = useQuery({
    ...orpc.crm.priceLists.get.queryOptions({
      input: { priceListId: selectedPlId ?? '' },
    }),
    enabled: selectedPlId !== null,
  });

  const presetsQuery = useQuery({
    ...orpc.crm.quotes.presets.list.queryOptions({ input: {} }),
    enabled: canManage && (selectedPlId !== null || bundleDialogOpen),
    retry: false,
  });

  const bundlesQuery = useQuery({
    ...orpc.crm.bundles.list.queryOptions({
      input: {
        ...(statusFilter !== 'all' ? { status: statusFilter as CrmItemBundleStatus } : {}),
        ...(trimmedSearch ? { search: trimmedSearch } : {}),
        limit: 100,
      },
    }),
    enabled: section === 'bundles',
  });

  const invalidatePriceLists = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.priceLists.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.tiers.key() });
  };

  const invalidateBundles = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.bundles.key() });
  };

  const createPlMutation = useMutation(
    orpc.crm.priceLists.create.mutationOptions({
      onSuccess: (created) => {
        setPlDialogOpen(false);
        setEditingPl(null);
        setPlError(null);
        invalidatePriceLists();
        setSelectedPlId(created.id);
        toast(t('priceLists.createdToast'), 'success');
      },
      onError: (err) => setPlError(errorMessage(err)),
    }),
  );

  const updatePlMutation = useMutation(
    orpc.crm.priceLists.update.mutationOptions({
      onSuccess: () => {
        setPlDialogOpen(false);
        setEditingPl(null);
        setPlError(null);
        invalidatePriceLists();
        toast(t('priceLists.updatedToast'), 'success');
      },
      onError: (err) => setPlError(errorMessage(err)),
    }),
  );

  const setPlStatusMutation = useMutation(
    orpc.crm.priceLists.setStatus.mutationOptions({
      onSuccess: invalidatePriceLists,
    }),
  );

  const upsertRuleMutation = useMutation(
    orpc.crm.priceLists.upsertItem.mutationOptions({
      onSuccess: () => {
        setRuleForm(emptyRuleForm());
        setRuleError(null);
        invalidatePriceLists();
        toast(t('priceLists.ruleSavedToast'), 'success');
      },
      onError: (err) => setRuleError(errorMessage(err)),
    }),
  );

  const deleteRuleMutation = useMutation(
    orpc.crm.priceLists.deleteItem.mutationOptions({
      onSuccess: () => {
        invalidatePriceLists();
        toast(t('priceLists.ruleDeletedToast'), 'success');
      },
    }),
  );

  const createBundleMutation = useMutation(
    orpc.crm.bundles.create.mutationOptions({
      onSuccess: () => {
        setBundleDialogOpen(false);
        setEditingBundleId(null);
        setBundleError(null);
        invalidateBundles();
        toast(t('bundles.createdToast'), 'success');
      },
      onError: (err) => setBundleError(errorMessage(err)),
    }),
  );

  const updateBundleMutation = useMutation(
    orpc.crm.bundles.update.mutationOptions({
      onSuccess: () => {
        setBundleDialogOpen(false);
        setEditingBundleId(null);
        setBundleError(null);
        invalidateBundles();
        toast(t('bundles.updatedToast'), 'success');
      },
      onError: (err) => setBundleError(errorMessage(err)),
    }),
  );

  const setBundleStatusMutation = useMutation(
    orpc.crm.bundles.setStatus.mutationOptions({
      onSuccess: invalidateBundles,
    }),
  );

  const loadBundleForEdit = useMutation({
    mutationFn: (bundleId: string) => client.crm.bundles.get({ bundleId }),
    onSuccess: (detail: ItemBundleDetail) => {
      setEditingBundleId(detail.id);
      setBundleForm({
        code: detail.code,
        name: detail.name,
        description: detail.description ?? '',
        currency: detail.currency,
        pricingMode: detail.pricingMode,
        bundlePrice: detail.bundlePrice ?? '',
        discountPercent: detail.discountPercent ?? '',
        lines:
          detail.lines.length > 0
            ? detail.lines.map((l) => ({
                key: bundleLineKey++,
                description: l.description,
                unit: l.unit ?? '',
                quantity: l.quantity,
                unitPrice: l.unitPrice,
                vatRate: l.vatRate,
                stockItemId: l.stockItemId,
                quotePresetId: l.quotePresetId,
              }))
            : [blankBundleLine(defaultVat)],
      });
      setBundleError(null);
      setBundleDialogOpen(true);
    },
  });

  const openCreatePl = () => {
    setEditingPl(null);
    setPlForm(emptyPriceListForm(baseCurrency));
    setPlError(null);
    setPlDialogOpen(true);
  };

  const openEditPl = (pl: PriceListSummary) => {
    setEditingPl(pl);
    setPlForm({
      code: pl.code,
      name: pl.name,
      description: pl.description ?? '',
      currency: pl.currency,
      defaultDiscountPercent: pl.defaultDiscountPercent,
    });
    setPlError(null);
    setPlDialogOpen(true);
  };

  const submitPlForm = (e: FormEvent) => {
    e.preventDefault();
    const code = plForm.code.trim().toUpperCase();
    if (!CRM_PRICE_LIST_CODE_RE.test(code)) {
      setPlError(t('priceLists.invalidCodeError'));
      return;
    }
    const name = plForm.name.trim();
    if (!name) {
      setPlError(t('priceLists.nameRequiredError'));
      return;
    }
    const discount = parsePercentInput(plForm.defaultDiscountPercent || '0');
    if (!discount || new Decimal(discount).gte(100)) {
      setPlError(t('priceLists.invalidDiscountError'));
      return;
    }
    if (editingPl) {
      updatePlMutation.mutate({
        priceListId: editingPl.id,
        code,
        name,
        description: plForm.description.trim() || null,
        currency: plForm.currency,
        defaultDiscountPercent: discount,
      });
    } else {
      createPlMutation.mutate({
        code,
        name,
        description: plForm.description.trim() || null,
        currency: plForm.currency,
        defaultDiscountPercent: discount,
      });
    }
  };

  const submitRuleForm = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedPlId) return;
    const label = ruleForm.itemLabel.trim();
    if (!label) {
      setRuleError(t('priceLists.ruleLabelRequired'));
      return;
    }
    if (ruleForm.targetKind === 'quote_preset' && !ruleForm.quotePresetId) {
      setRuleError(t('priceLists.rulePresetRequired'));
      return;
    }
    const ruleMinorUnits =
      CURRENCY_MINOR_UNITS[(priceListDetailQuery.data?.currency ?? baseCurrency).trim().toUpperCase()] ?? 0;
    const minQty = parseQuantityInput(ruleForm.minQuantity || '1');
    if (!minQty || new Decimal(minQty).lte(0)) {
      setRuleError(t('priceLists.ruleInvalidQty'));
      return;
    }
    const fixedPrice =
      ruleForm.pricingMode === 'fixed' ? parseUnitPriceInput(ruleForm.fixedUnitPrice, ruleMinorUnits) : null;
    const discPct = ruleForm.pricingMode === 'percent_discount' ? parsePercentInput(ruleForm.discountPercent) : null;
    if (ruleForm.pricingMode === 'fixed' && (!fixedPrice || new Decimal(fixedPrice).lte(0))) {
      setRuleError(t('priceLists.ruleInvalidPrice'));
      return;
    }
    if (
      ruleForm.pricingMode === 'percent_discount' &&
      (!discPct || new Decimal(discPct).lt(0) || new Decimal(discPct).gte(100))
    ) {
      setRuleError(t('priceLists.invalidDiscountError'));
      return;
    }
    const floorPrice = ruleForm.floorUnitPrice.trim()
      ? parseUnitPriceInput(ruleForm.floorUnitPrice, ruleMinorUnits)
      : null;
    if (ruleForm.floorUnitPrice.trim() && (!floorPrice || new Decimal(floorPrice).lte(0))) {
      setRuleError(t('priceLists.ruleInvalidFloor'));
      return;
    }
    upsertRuleMutation.mutate({
      priceListId: selectedPlId,
      ...(ruleForm.itemId ? { itemId: ruleForm.itemId } : {}),
      targetKind: ruleForm.targetKind,
      ...(ruleForm.targetKind === 'stock_item' && ruleForm.stockItemId ? { stockItemId: ruleForm.stockItemId } : {}),
      ...(ruleForm.targetKind === 'quote_preset' ? { quotePresetId: ruleForm.quotePresetId } : {}),
      itemLabel: label,
      unit: ruleForm.unit.trim() || null,
      minQuantity: minQty,
      pricingMode: ruleForm.pricingMode,
      fixedUnitPrice: fixedPrice,
      discountPercent: discPct,
      floorUnitPrice: floorPrice,
    });
  };

  const editRule = (item: PriceListItem) => {
    setRuleForm({
      itemId: item.id,
      targetKind: item.targetKind,
      stockItemId: item.stockItemId ?? '',
      quotePresetId: item.quotePresetId ?? '',
      itemLabel: item.itemLabel,
      unit: item.unit ?? '',
      minQuantity: item.minQuantity,
      pricingMode: item.pricingMode,
      fixedUnitPrice: item.fixedUnitPrice ?? '',
      discountPercent: item.discountPercent ?? '',
      floorUnitPrice: item.floorUnitPrice ?? '',
    });
    setRuleError(null);
  };

  const openCreateBundle = () => {
    setEditingBundleId(null);
    setBundleForm(emptyBundleForm(baseCurrency, defaultVat));
    setBundleError(null);
    setBundleDialogOpen(true);
  };

  const updateBundleLine = (key: number, patch: Partial<BundleLineDraft>) => {
    setBundleForm((prev) => ({
      ...prev,
      lines: prev.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)),
    }));
  };

  const bundlePreviewSubtotal = useMemo(() => {
    const minorUnits = CURRENCY_MINOR_UNITS[bundleForm.currency.trim().toUpperCase()] ?? 0;
    const computed: Array<{ amount: string; vatAmount: string }> = [];
    for (const line of bundleForm.lines) {
      const qty = parseQuantityInput(line.quantity);
      const price = parseUnitPriceInput(line.unitPrice, minorUnits);
      if (!qty || !price) continue;
      const calc = tryComputeLineTotals({
        quantity: qty,
        unitPrice: price,
        discountPercent: '0',
        vatRate: line.vatRate,
        minorUnits,
      });
      if (calc) computed.push({ amount: calc.amount, vatAmount: calc.vatAmount });
    }
    return sumLineTotals(computed);
  }, [bundleForm.currency, bundleForm.lines]);

  const submitBundleForm = (e: FormEvent) => {
    e.preventDefault();
    const code = bundleForm.code.trim().toUpperCase();
    if (!CRM_PRICE_LIST_CODE_RE.test(code)) {
      setBundleError(t('bundles.invalidCodeError'));
      return;
    }
    const name = bundleForm.name.trim();
    if (!name) {
      setBundleError(t('bundles.nameRequiredError'));
      return;
    }
    const bundleMinorUnits = CURRENCY_MINOR_UNITS[bundleForm.currency.trim().toUpperCase()] ?? 0;
    let bundlePrice: string | null = null;
    let discountPercent: string | null = null;
    if (bundleForm.pricingMode === 'fixed_bundle_price') {
      bundlePrice = parseUnitPriceInput(bundleForm.bundlePrice, bundleMinorUnits);
      if (!bundlePrice || new Decimal(bundlePrice).lte(0)) {
        setBundleError(t('bundles.invalidBundlePriceError'));
        return;
      }
    } else if (bundleForm.pricingMode === 'percent_discount') {
      discountPercent = parsePercentInput(bundleForm.discountPercent);
      if (!discountPercent || new Decimal(discountPercent).lte(0) || new Decimal(discountPercent).gte(100)) {
        setBundleError(t('bundles.invalidDiscountError'));
        return;
      }
    }
    const parsedLines = [];
    for (const line of bundleForm.lines) {
      const desc = line.description.trim();
      const qty = parseQuantityInput(line.quantity);
      const price = parseUnitPriceInput(line.unitPrice, bundleMinorUnits);
      if (!desc || !qty || !price || new Decimal(qty).lte(0) || new Decimal(price).lte(0)) {
        setBundleError(t('bundles.invalidLinesError'));
        return;
      }
      parsedLines.push({
        description: desc,
        unit: line.unit.trim() || null,
        quantity: qty,
        unitPrice: price,
        vatRate: line.vatRate,
        ...(line.stockItemId ? { stockItemId: line.stockItemId } : {}),
        ...(line.quotePresetId ? { quotePresetId: line.quotePresetId } : {}),
      });
    }
    if (parsedLines.length === 0) {
      setBundleError(t('bundles.invalidLinesError'));
      return;
    }
    if (editingBundleId) {
      updateBundleMutation.mutate({
        bundleId: editingBundleId,
        code,
        name,
        description: bundleForm.description.trim() || null,
        currency: bundleForm.currency,
        pricingMode: bundleForm.pricingMode,
        bundlePrice,
        discountPercent,
        lines: parsedLines,
      });
    } else {
      createBundleMutation.mutate({
        code,
        name,
        description: bundleForm.description.trim() || null,
        currency: bundleForm.currency,
        pricingMode: bundleForm.pricingMode,
        bundlePrice,
        discountPercent,
        lines: parsedLines,
      });
    }
  };

  const priceLists = priceListsQuery.data?.items ?? [];
  const bundles = bundlesQuery.data?.items ?? [];
  const presets = presetsQuery.data ?? [];

  return (
    <div className="space-y-4" data-testid="price-lists-bundles-tab">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            value={section}
            onValueChange={(v) => setSection(v as PricingSection)}
            data-testid="pricing-section-tabs"
          >
            <TabsList>
              <TabsTrigger value="price_lists" data-testid="pricing-subtab-price-lists">
                {t('tabs.priceLists')}
              </TabsTrigger>
              <TabsTrigger value="bundles" data-testid="pricing-subtab-bundles">
                {t('tabs.bundles')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {canManage && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={section === 'price_lists' ? openCreatePl : openCreateBundle}
              data-testid={section === 'price_lists' ? 'price-list-create-btn' : 'bundle-create-btn'}
            >
              {section === 'price_lists' ? t('priceLists.createButton') : t('bundles.createButton')}
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          className="min-h-11 w-full sm:max-w-xs"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('searchPlaceholder')}
          aria-label={t('searchPlaceholder')}
          data-testid="pricing-search-input"
        />
        <NativeSelect
          className="min-h-11 w-auto min-w-36"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          aria-label={t('statusFilterLabel')}
          data-testid="pricing-status-filter"
        >
          <NativeSelectOption value="all">{t('statusFilter.all')}</NativeSelectOption>
          <NativeSelectOption value="active">{t('statusFilter.active')}</NativeSelectOption>
          <NativeSelectOption value="archived">{t('statusFilter.archived')}</NativeSelectOption>
        </NativeSelect>
      </div>

      {section === 'price_lists' ? (
        priceListsQuery.isPending ? (
          <TableSkeleton rows={4} columns={6} />
        ) : priceListsQuery.isError ? (
          <LoadError error={priceListsQuery.error} refetch={() => void priceListsQuery.refetch()} />
        ) : priceLists.length === 0 ? (
          <Empty
            title={t('priceLists.emptyTitle')}
            hint={t('priceLists.emptyBody')}
            action={
              canManage ? (
                <Button type="button" size="sm" className={PHONE_TARGET} onClick={openCreatePl}>
                  {t('priceLists.createButton')}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <DataTable
            head={[
              t('priceLists.columns.code'),
              t('priceLists.columns.name'),
              t('priceLists.columns.currency'),
              t('priceLists.columns.defaultDiscount'),
              t('priceLists.columns.coverage'),
              t('priceLists.columns.status'),
              t('priceLists.columns.actions'),
            ]}
          >
            {priceLists.map((pl) => (
              <TableRow key={pl.id} data-testid={`price-list-row-${pl.code}`}>
                <TableCell className="text-sm">
                  <CodeText>{pl.code}</CodeText>
                </TableCell>
                <TableCell className="text-sm">
                  <button
                    type="button"
                    className="text-left font-medium text-foreground hover:underline"
                    onClick={() => {
                      setSelectedPlId(pl.id);
                      setRuleForm(emptyRuleForm());
                      setRuleError(null);
                    }}
                  >
                    {pl.name}
                  </button>
                  {pl.description && <p className="text-xs text-muted-foreground">{pl.description}</p>}
                </TableCell>
                <TableCell className="text-sm">{pl.currency}</TableCell>
                <TableCell className="text-sm tabular-nums">{pl.defaultDiscountPercent}%</TableCell>
                <TableCell className="text-xs text-muted-foreground tabular-nums">
                  {t('priceLists.coverageSummary', {
                    rules: String(pl.itemCount),
                    parties: String(pl.assignedPartyCount),
                    tiers: String(pl.linkedTierCount),
                  })}
                </TableCell>
                <TableCell className="text-sm">
                  <Badge variant={pl.status === 'active' ? 'success' : 'outline'}>
                    {t(`status.${pl.status}`)}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm">
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setSelectedPlId(pl.id);
                        setRuleForm(emptyRuleForm());
                        setRuleError(null);
                      }}
                      data-testid={`price-list-rules-btn-${pl.code}`}
                    >
                      {t('priceLists.rulesAction', { count: String(pl.itemCount) })}
                    </Button>
                    {canManage && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          onClick={() => openEditPl(pl)}
                        >
                          {t('editAction')}
                        </Button>
                        <ConfirmDialog
                          title={pl.status === 'active' ? t('priceLists.archiveTitle') : t('priceLists.restoreTitle')}
                          render={<Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} />}
                          description={
                            pl.status === 'active'
                              ? t('priceLists.archiveBody', { name: pl.name })
                              : t('priceLists.restoreBody', { name: pl.name })
                          }
                          confirm={pl.status === 'active' ? t('archiveAction') : t('restoreAction')}
                          destructive={pl.status === 'active'}
                          onConfirm={() =>
                            setPlStatusMutation.mutate({
                              priceListId: pl.id,
                              status: pl.status === 'active' ? 'archived' : 'active',
                            })
                          }
                        >
                          {pl.status === 'active' ? t('archiveAction') : t('restoreAction')}
                        </ConfirmDialog>
                      </>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )
      ) : bundlesQuery.isPending ? (
        <TableSkeleton rows={4} columns={6} />
      ) : bundlesQuery.isError ? (
        <LoadError error={bundlesQuery.error} refetch={() => void bundlesQuery.refetch()} />
      ) : bundles.length === 0 ? (
        <Empty
          title={t('bundles.emptyTitle')}
          hint={t('bundles.emptyBody')}
          action={
            canManage ? (
              <Button type="button" size="sm" className={PHONE_TARGET} onClick={openCreateBundle}>
                {t('bundles.createButton')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <DataTable
          head={[
            t('bundles.columns.code'),
            t('bundles.columns.name'),
            t('bundles.columns.pricing'),
            t('bundles.columns.lines'),
            t('bundles.columns.estimatedTotal'),
            t('bundles.columns.status'),
            ...(canManage ? [t('bundles.columns.actions')] : []),
          ]}
        >
          {bundles.map((bundle: ItemBundleSummary) => (
            <TableRow key={bundle.id} data-testid={`bundle-row-${bundle.code}`}>
              <TableCell className="text-sm">
                <CodeText>{bundle.code}</CodeText>
              </TableCell>
              <TableCell className="text-sm">
                <span className="font-medium text-foreground">{bundle.name}</span>
                {bundle.description && <p className="text-xs text-muted-foreground">{bundle.description}</p>}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {bundle.pricingMode === 'fixed_bundle_price' && bundle.bundlePrice
                  ? t('bundles.pricingSummary.fixed', {
                      amount: formatMoney(bundle.bundlePrice, locale, bundle.currency),
                    })
                  : bundle.pricingMode === 'percent_discount' && bundle.discountPercent
                    ? t('bundles.pricingSummary.percent', { percent: bundle.discountPercent })
                    : t('bundles.pricingSummary.sumLines')}
              </TableCell>
              <TableCell className="text-sm tabular-nums">{bundle.lineCount}</TableCell>
              <TableCell className="text-sm">
                <MoneyText>{formatMoney(bundle.computedTotal, locale, bundle.currency)}</MoneyText>
              </TableCell>
              <TableCell className="text-sm">
                <Badge variant={bundle.status === 'active' ? 'success' : 'outline'}>
                  {t(`status.${bundle.status}`)}
                </Badge>
              </TableCell>
              {canManage && (
                <TableCell className="text-sm">
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      loading={loadBundleForEdit.isPending}
                      onClick={() => loadBundleForEdit.mutate(bundle.id)}
                      data-testid={`bundle-edit-btn-${bundle.code}`}
                    >
                      {t('editAction')}
                    </Button>
                    <ConfirmDialog
                      title={bundle.status === 'active' ? t('bundles.archiveTitle') : t('bundles.restoreTitle')}
                      render={<Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} />}
                      description={
                        bundle.status === 'active'
                          ? t('bundles.archiveBody', { name: bundle.name })
                          : t('bundles.restoreBody', { name: bundle.name })
                      }
                      confirm={bundle.status === 'active' ? t('archiveAction') : t('restoreAction')}
                      destructive={bundle.status === 'active'}
                      onConfirm={() =>
                        setBundleStatusMutation.mutate({
                          bundleId: bundle.id,
                          status: bundle.status === 'active' ? 'archived' : 'active',
                        })
                      }
                    >
                      {bundle.status === 'active' ? t('archiveAction') : t('restoreAction')}
                    </ConfirmDialog>
                  </div>
                </TableCell>
              )}
            </TableRow>
          ))}
        </DataTable>
      )}

      {/* Create / Edit Price List Dialog */}
      <Dialog open={plDialogOpen} onOpenChange={setPlDialogOpen}>
        <DialogContent className="max-w-lg" closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{editingPl ? t('priceLists.editTitle') : t('priceLists.createTitle')}</DialogTitle>
            <DialogDescription>{t('priceLists.dialogHint')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={submitPlForm} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('priceLists.fields.code')}>
                {(c) => (
                  <Input
                    {...c}
                    value={plForm.code}
                    maxLength={32}
                    placeholder="WHOLESALE-VN"
                    className="min-h-11 uppercase"
                    onChange={(e) => setPlForm((prev) => ({ ...prev, code: e.target.value.toUpperCase() }))}
                    data-testid="price-list-code-input"
                  />
                )}
              </Field>
              <Field label={t('priceLists.fields.currency')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    value={plForm.currency}
                    disabled={editingPl !== null && editingPl.itemCount > 0}
                    className="min-h-11 w-full"
                    onChange={(e) => setPlForm((prev) => ({ ...prev, currency: e.target.value }))}
                  >
                    {currencyOptions.map((code) => (
                      <NativeSelectOption key={code} value={code}>
                        {code}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            <Field label={t('priceLists.fields.name')}>
              {(c) => (
                <Input
                  {...c}
                  value={plForm.name}
                  maxLength={120}
                  className="min-h-11"
                  onChange={(e) => setPlForm((prev) => ({ ...prev, name: e.target.value }))}
                  data-testid="price-list-name-input"
                />
              )}
            </Field>
            <Field label={t('priceLists.fields.defaultDiscount')}>
              {(c) => (
                <Input
                  {...c}
                  inputMode="decimal"
                  value={plForm.defaultDiscountPercent}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => setPlForm((prev) => ({ ...prev, defaultDiscountPercent: e.target.value }))}
                  data-testid="price-list-discount-input"
                />
              )}
            </Field>
            <Field label={t('priceLists.fields.description')}>
              {(c) => (
                <Textarea
                  {...c}
                  rows={2}
                  maxLength={500}
                  value={plForm.description}
                  onChange={(e) => setPlForm((prev) => ({ ...prev, description: e.target.value }))}
                />
              )}
            </Field>
            {plError && <ErrorText>{plError}</ErrorText>}
            <DialogFooter>
              <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={() => setPlDialogOpen(false)}>
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={createPlMutation.isPending || updatePlMutation.isPending}
                data-testid="price-list-save-btn"
              >
                {t('saveAction')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Price List Rules Detail Dialog */}
      <Dialog open={selectedPlId !== null} onOpenChange={(open) => !open && setSelectedPlId(null)}>
        <DialogContent className="max-h-[90dvh] max-w-3xl overflow-y-auto" closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>
              {priceListDetailQuery.data
                ? `${priceListDetailQuery.data.name} (${priceListDetailQuery.data.code})`
                : t('priceLists.rulesTitle')}
            </DialogTitle>
            <DialogDescription>{t('priceLists.rulesSubtitle')}</DialogDescription>
          </DialogHeader>
          {priceListDetailQuery.isPending ? (
            <TableSkeleton rows={3} columns={4} />
          ) : priceListDetailQuery.isError ? (
            <LoadError error={priceListDetailQuery.error} refetch={() => void priceListDetailQuery.refetch()} />
          ) : priceListDetailQuery.data ? (
            <div className="space-y-4">
              {priceListDetailQuery.data.items.length === 0 ? (
                <p className="rounded-md border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                  {t('priceLists.noRulesYet')}
                </p>
              ) : (
                <div className="space-y-2">
                  {priceListDetailQuery.data.items.map((item) => (
                    <Card key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">{item.itemLabel}</span>
                          <Badge variant="outline">{t(`priceLists.targetKinds.${item.targetKind}`)}</Badge>
                          <Badge variant="secondary" className="tabular-nums">
                            {t('priceLists.minQtyBadge', { qty: item.minQuantity })}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {item.pricingMode === 'fixed' && item.fixedUnitPrice
                            ? t('priceLists.fixedRuleSummary', {
                                price: formatMoney(item.fixedUnitPrice, locale, priceListDetailQuery.data.currency),
                              })
                            : t('priceLists.percentRuleSummary', { percent: item.discountPercent ?? '0' })}
                          {item.floorUnitPrice
                            ? ` · ${t('priceLists.floorSummary', {
                                floor: formatMoney(item.floorUnitPrice, locale, priceListDetailQuery.data.currency),
                              })}`
                            : ''}
                        </p>
                      </div>
                      {canManage && (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            onClick={() => editRule(item)}
                          >
                            {t('editAction')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            loading={deleteRuleMutation.isPending}
                            onClick={() =>
                              deleteRuleMutation.mutate({
                                priceListId: priceListDetailQuery.data.id,
                                itemId: item.id,
                              })
                            }
                          >
                            {t('deleteAction')}
                          </Button>
                        </div>
                      )}
                    </Card>
                  ))}
                </div>
              )}

              {canManage && (
                <form
                  onSubmit={submitRuleForm}
                  className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                  data-testid="price-list-rule-form"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-sm font-medium text-foreground">
                      {ruleForm.itemId ? t('priceLists.editRuleTitle') : t('priceLists.addRuleTitle')}
                    </h4>
                    {ruleForm.itemId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setRuleForm(emptyRuleForm());
                          setRuleError(null);
                        }}
                      >
                        {tc('cancel')}
                      </Button>
                    )}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('priceLists.ruleFields.targetKind')}>
                      {(c) => (
                        <NativeSelect
                          {...c}
                          className="min-h-11 w-full"
                          disabled={ruleForm.targetKind === 'stock_item'}
                          value={ruleForm.targetKind}
                          onChange={(e) =>
                            setRuleForm((prev) => ({
                              ...prev,
                              targetKind: e.target.value as CrmPriceListItemTargetKind,
                              stockItemId: '',
                              quotePresetId: '',
                              unit: '',
                            }))
                          }
                        >
                          {CRM_PRICE_LIST_ITEM_TARGET_KINDS.filter(
                            (k) => k !== 'stock_item' || ruleForm.targetKind === 'stock_item',
                          ).map((kind) => (
                            <NativeSelectOption key={kind} value={kind}>
                              {t(`priceLists.targetKinds.${kind}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                    </Field>
                    {ruleForm.targetKind === 'quote_preset' && (
                      <Field label={t('priceLists.ruleFields.preset')}>
                        {(c) => (
                          <NativeSelect
                            {...c}
                            className="min-h-11 w-full"
                            value={ruleForm.quotePresetId}
                            onChange={(e) => {
                              const picked = presets.find((p) => p.id === e.target.value);
                              setRuleForm((prev) => ({
                                ...prev,
                                quotePresetId: e.target.value,
                                itemLabel: picked ? picked.name.slice(0, 240) : prev.itemLabel,
                                unit: picked ? (picked.unit ?? '') : '',
                              }));
                            }}
                          >
                            <NativeSelectOption value="">{t('priceLists.ruleFields.pickPreset')}</NativeSelectOption>
                            {presets.map((p) => (
                              <NativeSelectOption key={p.id} value={p.id}>
                                {p.name}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    )}
                    <Field label={t('priceLists.ruleFields.itemLabel')}>
                      {(c) => (
                        <Input
                          {...c}
                          className="min-h-11"
                          maxLength={240}
                          value={ruleForm.itemLabel}
                          onChange={(e) => setRuleForm((prev) => ({ ...prev, itemLabel: e.target.value }))}
                          data-testid="price-list-rule-label"
                        />
                      )}
                    </Field>
                    <Field label={t('priceLists.ruleFields.unit')}>
                      {(c) => (
                        <Input
                          {...c}
                          className="min-h-11"
                          maxLength={30}
                          value={ruleForm.unit}
                          onChange={(e) => setRuleForm((prev) => ({ ...prev, unit: e.target.value }))}
                          data-testid="price-list-rule-unit"
                        />
                      )}
                    </Field>
                    <Field label={t('priceLists.ruleFields.minQuantity')}>
                      {(c) => (
                        <Input
                          {...c}
                          inputMode="decimal"
                          className="min-h-11 tabular-nums"
                          value={ruleForm.minQuantity}
                          onChange={(e) => setRuleForm((prev) => ({ ...prev, minQuantity: e.target.value }))}
                          data-testid="price-list-rule-min-qty"
                        />
                      )}
                    </Field>
                    <Field label={t('priceLists.ruleFields.pricingMode')}>
                      {(c) => (
                        <NativeSelect
                          {...c}
                          className="min-h-11 w-full"
                          value={ruleForm.pricingMode}
                          onChange={(e) =>
                            setRuleForm((prev) => ({
                              ...prev,
                              pricingMode: e.target.value as CrmPriceListItemPricingMode,
                            }))
                          }
                        >
                          {CRM_PRICE_LIST_ITEM_PRICING_MODES.map((mode) => (
                            <NativeSelectOption key={mode} value={mode}>
                              {t(`priceLists.pricingModes.${mode}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                    </Field>
                    {ruleForm.pricingMode === 'fixed' ? (
                      <Field label={t('priceLists.ruleFields.fixedUnitPrice', { currency: priceListDetailQuery.data.currency })}>
                        {(c) => (
                          <Input
                            {...c}
                            inputMode="decimal"
                            className="min-h-11 tabular-nums"
                            value={ruleForm.fixedUnitPrice}
                            onChange={(e) => setRuleForm((prev) => ({ ...prev, fixedUnitPrice: e.target.value }))}
                            data-testid="price-list-rule-fixed-price"
                          />
                        )}
                      </Field>
                    ) : (
                      <Field label={t('priceLists.ruleFields.discountPercent')}>
                        {(c) => (
                          <Input
                            {...c}
                            inputMode="decimal"
                            className="min-h-11 tabular-nums"
                            value={ruleForm.discountPercent}
                            onChange={(e) => setRuleForm((prev) => ({ ...prev, discountPercent: e.target.value }))}
                            data-testid="price-list-rule-discount-pct"
                          />
                        )}
                      </Field>
                    )}
                    <Field label={t('priceLists.ruleFields.floorUnitPrice', { currency: priceListDetailQuery.data.currency })}>
                      {(c) => (
                        <Input
                          {...c}
                          inputMode="decimal"
                          className="min-h-11 tabular-nums"
                          value={ruleForm.floorUnitPrice}
                          onChange={(e) => setRuleForm((prev) => ({ ...prev, floorUnitPrice: e.target.value }))}
                          data-testid="price-list-rule-floor-price"
                        />
                      )}
                    </Field>
                  </div>
                  {ruleError && <ErrorText>{ruleError}</ErrorText>}
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={upsertRuleMutation.isPending}
                      data-testid="price-list-rule-save-btn"
                    >
                      {ruleForm.itemId ? t('saveAction') : t('priceLists.addRuleButton')}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Create / Edit Combo Bundle Dialog */}
      <Dialog open={bundleDialogOpen} onOpenChange={setBundleDialogOpen}>
        <DialogContent className="max-h-[90dvh] max-w-3xl overflow-y-auto" closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{editingBundleId ? t('bundles.editTitle') : t('bundles.createTitle')}</DialogTitle>
            <DialogDescription>{t('bundles.dialogHint')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={submitBundleForm} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('bundles.fields.code')}>
                {(c) => (
                  <Input
                    {...c}
                    maxLength={32}
                    placeholder="COMBO-START"
                    className="min-h-11 uppercase"
                    value={bundleForm.code}
                    onChange={(e) => setBundleForm((prev) => ({ ...prev, code: e.target.value.toUpperCase() }))}
                    data-testid="bundle-code-input"
                  />
                )}
              </Field>
              <Field label={t('bundles.fields.currency')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="min-h-11 w-full"
                    value={bundleForm.currency}
                    onChange={(e) => setBundleForm((prev) => ({ ...prev, currency: e.target.value }))}
                  >
                    {currencyOptions.map((code) => (
                      <NativeSelectOption key={code} value={code}>
                        {code}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            <Field label={t('bundles.fields.name')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={120}
                  className="min-h-11"
                  value={bundleForm.name}
                  onChange={(e) => setBundleForm((prev) => ({ ...prev, name: e.target.value }))}
                  data-testid="bundle-name-input"
                />
              )}
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('bundles.fields.pricingMode')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    className="min-h-11 w-full"
                    value={bundleForm.pricingMode}
                    onChange={(e) =>
                      setBundleForm((prev) => ({
                        ...prev,
                        pricingMode: e.target.value as CrmItemBundlePricingMode,
                      }))
                    }
                    data-testid="bundle-pricing-mode-select"
                  >
                    {CRM_ITEM_BUNDLE_PRICING_MODES.map((mode) => (
                      <NativeSelectOption key={mode} value={mode}>
                        {t(`bundles.pricingModes.${mode}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              {bundleForm.pricingMode === 'fixed_bundle_price' && (
                <Field label={t('bundles.fields.bundlePrice', { currency: bundleForm.currency })}>
                  {(c) => (
                    <Input
                      {...c}
                      inputMode="decimal"
                      className="min-h-11 tabular-nums"
                      value={bundleForm.bundlePrice}
                      onChange={(e) => setBundleForm((prev) => ({ ...prev, bundlePrice: e.target.value }))}
                      data-testid="bundle-fixed-price-input"
                    />
                  )}
                </Field>
              )}
              {bundleForm.pricingMode === 'percent_discount' && (
                <Field label={t('bundles.fields.discountPercent')}>
                  {(c) => (
                    <Input
                      {...c}
                      inputMode="decimal"
                      className="min-h-11 tabular-nums"
                      value={bundleForm.discountPercent}
                      onChange={(e) => setBundleForm((prev) => ({ ...prev, discountPercent: e.target.value }))}
                      data-testid="bundle-discount-pct-input"
                    />
                  )}
                </Field>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-foreground">{t('bundles.linesTitle')}</h4>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('bundles.linesSubtotalPreview', {
                    amount: formatMoney(bundlePreviewSubtotal.subtotal, locale, bundleForm.currency),
                  })}
                </span>
              </div>
              {bundleForm.lines.map((line, idx) => (
                <div key={line.key} className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-6">
                  <Field label={t('bundles.lineFields.description', { n: String(idx + 1) })} className="sm:col-span-6">
                    {(c) => (
                      <Input
                        {...c}
                        maxLength={QUOTE_DESCRIPTION_MAX}
                        className="min-h-11"
                        value={line.description}
                        onChange={(e) => updateBundleLine(line.key, { description: e.target.value })}
                        data-testid={`bundle-line-desc-${idx}`}
                      />
                    )}
                  </Field>
                  <Field label={t('bundles.lineFields.quantity')} className="sm:col-span-1">
                    {(c) => (
                      <Input
                        {...c}
                        inputMode="decimal"
                        className="min-h-11 tabular-nums"
                        value={line.quantity}
                        onChange={(e) => updateBundleLine(line.key, { quantity: e.target.value })}
                        data-testid={`bundle-line-qty-${idx}`}
                      />
                    )}
                  </Field>
                  <Field label={t('bundles.lineFields.unit')} className="sm:col-span-1">
                    {(c) => (
                      <Input
                        {...c}
                        maxLength={QUOTE_UNIT_MAX}
                        className="min-h-11"
                        value={line.unit}
                        onChange={(e) => updateBundleLine(line.key, { unit: e.target.value })}
                      />
                    )}
                  </Field>
                  <Field label={t('bundles.lineFields.unitPrice')} className="sm:col-span-2">
                    {(c) => (
                      <Input
                        {...c}
                        inputMode="decimal"
                        className="min-h-11 tabular-nums"
                        value={line.unitPrice}
                        onChange={(e) => updateBundleLine(line.key, { unitPrice: e.target.value })}
                        data-testid={`bundle-line-price-${idx}`}
                      />
                    )}
                  </Field>
                  <Field label={t('bundles.lineFields.vat')} className="sm:col-span-1">
                    {(c) => (
                      <NativeSelect
                        {...c}
                        className="min-h-11 w-full"
                        value={line.vatRate}
                        onChange={(e) => updateBundleLine(line.key, { vatRate: e.target.value })}
                      >
                        {(VAT_RATES as readonly string[]).includes(line.vatRate) ? null : (
                          <NativeSelectOption value={line.vatRate}>{line.vatRate}</NativeSelectOption>
                        )}
                        {VAT_RATES.map((rate) => (
                          <NativeSelectOption key={rate} value={rate}>
                            {rate}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    )}
                  </Field>
                  <div className="flex items-end justify-end sm:col-span-1">
                    {bundleForm.lines.length > 1 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        onClick={() =>
                          setBundleForm((prev) => ({
                            ...prev,
                            lines: prev.lines.filter((l) => l.key !== line.key),
                          }))
                        }
                      >
                        {t('deleteAction')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
              {bundleForm.lines.length < CRM_ITEM_BUNDLE_LINES_MAX && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() =>
                    setBundleForm((prev) => ({
                      ...prev,
                      lines: [...prev.lines, blankBundleLine(defaultVat)],
                    }))
                  }
                  data-testid="bundle-add-line-btn"
                >
                  {t('bundles.addLineButton')}
                </Button>
              )}
            </div>

            {bundleError && <ErrorText>{bundleError}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => setBundleDialogOpen(false)}
              >
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={createBundleMutation.isPending || updateBundleMutation.isPending}
                data-testid="bundle-save-btn"
              >
                {t('saveAction')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
