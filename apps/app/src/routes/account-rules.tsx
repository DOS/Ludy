// Learned account rules in Settings (issue #1399, #1452): what purchase and sales approvals taught (a vendor's or
// customer's item and the account it was approved to) and the keyword rules owners and admins added, each with its
// provenance. Owners and admins remove any rule and add purchase or sales keyword rules; every role reads them. The
// server enforces every rule; the screen only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { isRevenueAccount, type CategorizationRule, type DocumentDirection, type Party } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { FormDialog } from '../components/form-dialog.tsx';
import { DuplicateHint } from '../components/form-panel.tsx';
import { ErrorText, Field, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { accountLabel, detectChartStyle, pickableAccounts } from '../lib/accounts.ts';
import { ACCOUNT_RULE_EVERY_VENDOR, filterPartyChoices, filterRulesByDirection, filterRulesByVendor, ruleVendorOptions } from '../lib/account-rules.ts';
import {
  accountRulesAuditCsvFilename,
  buildAccountRulesAuditCsv,
  downloadAccountingRulesCsv,
  filterAccountRulesBySearch,
  resolveOrgMatchesSlug,
} from '../lib/accounting-rules-csv.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { duplicateKeywordRule } from '../lib/duplicates.ts';
import { fold } from '../lib/palette.ts';
import { useDebounced } from '../lib/use-debounced.ts';

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.accountRules.list.key() });

function useOptionalRouteParams(): { slug?: unknown } | undefined {
  try {
    return useParams({ strict: false }) as { slug?: unknown } | undefined;
  } catch {
    return undefined;
  }
}
// All org parties (every role reads; AddKeywordRuleDialog only mounts for owners/admins). Uses parties.pick for truncated/include support (#8549).

type SelectedVendor = Pick<Party, 'id' | 'name' | 'taxCode'>;

type VendorOption = { kind: 'all'; id: string; label: string } | { kind: 'party'; id: string; party: Party };

function VendorPicker({
  direction,
  selected,
  query,
  error,
  inputRef,
  enabled = true,
  onSelect,
  onQueryChange,
}: {
  direction: DocumentDirection;
  selected: SelectedVendor | null;
  query: string;
  error: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  enabled?: boolean | undefined;
  onSelect: (party: SelectedVendor | null) => void;
  onQueryChange: (query: string) => void;
}) {
  const t = useTranslations('accountRules');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const ignoreNextFocusRef = useRef(false);
  const listId = useId();
  const copy =
    direction === 'sale'
      ? {
          label: t('customer'),
          hint: t('customerHint'),
          all: t('allCustomers'),
          clearAria: t('clearCustomerAria'),
          results: t('customerResults'),
          loading: t('customerLoading'),
          noMatch: t('customerNoMatch'),
        }
      : {
          label: t('vendor'),
          hint: t('vendorHint'),
          all: t('allVendors'),
          clearAria: t('clearVendorAria'),
          results: t('vendorResults'),
          loading: t('vendorLoading'),
          noMatch: t('vendorNoMatch'),
        };
  // All org parties via parties.pick (#8549): preserves `include` for an already-selected party outside the first page and queries server `q` when `truncated` is true.
  const initialParties = useQuery({
    ...orpc.parties.pick.queryOptions({ input: { all: true, ...(selected ? { include: [selected.id] } : {}) } }),
    enabled,
  });
  const serverCapped = enabled && initialParties.data?.truncated === true;
  const searchText = selected ? '' : query;
  const trimmedSearch = searchText.trim().slice(0, 100);
  const debouncedSearch = useDebounced(trimmedSearch, 250);
  const searchedParties = useQuery({
    ...orpc.parties.pick.queryOptions({ input: { q: debouncedSearch, all: true } }),
    enabled: enabled && serverCapped && debouncedSearch !== '',
  });
  const searchSettling = enabled && serverCapped && trimmedSearch !== '' && debouncedSearch !== trimmedSearch;
  const partySource = (() => {
    if (!enabled) return [];
    const initial = initialParties.data?.items ?? [];
    const extra = serverCapped && debouncedSearch !== '' ? (searchedParties.data?.items ?? []) : [];
    if (extra.length === 0) return initial;
    const seen = new Set(extra.map((p) => p.id));
    return [...extra, ...initial.filter((p) => !seen.has(p.id))];
  })();
  const serverTruncated =
    enabled &&
    (serverCapped && debouncedSearch !== '' ? searchedParties.data?.truncated : initialParties.data?.truncated) === true;
  const partiesPending =
    enabled && (initialParties.isPending || searchSettling || (serverCapped && debouncedSearch !== '' && searchedParties.isPending));
  const partiesError = enabled ? (initialParties.error ?? (serverCapped && debouncedSearch !== '' ? searchedParties.error : null)) : null;
  const matched = filterPartyChoices(partySource, searchText);
  const showEveryVendorOption = searchText.trim() === '' || fold(copy.all).includes(fold(searchText.trim()));
  const options: VendorOption[] = [
    ...(showEveryVendorOption ? [{ kind: 'all' as const, id: `${listId}-all`, label: copy.all }] : []),
    ...matched.items.map((party) => ({ kind: 'party' as const, id: `${listId}-p-${party.id}`, party })),
  ];
  const clampedActive = options.length === 0 ? -1 : Math.min(activeIndex, options.length - 1);
  const activeOption = clampedActive >= 0 ? options[clampedActive] : undefined;
  const listboxMounted = open && !partiesError && options.length > 0;

  const pickOption = (option: VendorOption) => {
    if (option.kind === 'all') onSelect(null);
    else onSelect({ id: option.party.id, name: option.party.name, taxCode: option.party.taxCode });
    onQueryChange('');
    setOpen(false);
    setActiveIndex(0);
  };

  const resetToAll = () => {
    onSelect(null);
    onQueryChange('');
    setOpen(false);
    setActiveIndex(0);
    if (document.activeElement !== inputRef.current) {
      ignoreNextFocusRef.current = true;
      inputRef.current?.focus();
      window.setTimeout(() => {
        ignoreNextFocusRef.current = false;
      }, 0);
    }
  };

  const moveActive = (delta: number) => {
    if (!open) {
      setOpen(true);
      setActiveIndex(delta > 0 ? 0 : Math.max(0, options.length - 1));
      return;
    }
    if (options.length === 0) return;
    const next = (clampedActive + delta + options.length) % options.length;
    setActiveIndex(next);
    const id = options[next]?.id;
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && open && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      if (activeOption) pickOption(activeOption);
    } else if (event.key === 'Escape' && open) {
      // Stop Escape from bubbling to FormDialog while closing the suggestion listbox.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      setOpen(false);
    }
  };

  const hint = selected
    ? selected.taxCode
      ? t('vendorSelectedWithTaxCode', { name: selected.name, taxCode: selected.taxCode })
      : t('vendorSelected', { name: selected.name })
    : copy.hint;

  return (
    <Field label={copy.label} hint={hint} error={error ?? undefined}>
      {(control) => (
        <div
          className="relative"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
          }}
        >
          <div className="flex items-center gap-1.5">
            <Input
              {...control}
              ref={inputRef}
              type="text"
              role="combobox"
              className="focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
              maxLength={100}
              autoComplete="off"
              aria-autocomplete="list"
              aria-expanded={open}
              aria-controls={listboxMounted ? listId : undefined}
              aria-activedescendant={listboxMounted && activeOption ? activeOption.id : undefined}
              placeholder={t('vendorPlaceholder')}
              value={selected ? selected.name : query}
              data-testid="account-rule-vendor-input"
              onFocus={() => {
                if (ignoreNextFocusRef.current) {
                  ignoreNextFocusRef.current = false;
                  return;
                }
                setOpen(true);
              }}
              onClick={() => setOpen(true)}
              onChange={(event) => {
                onSelect(null);
                onQueryChange(event.target.value);
                setOpen(true);
                setActiveIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
            {(selected !== null || query !== '') && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0 max-md:min-h-11"
                aria-label={copy.clearAria}
                data-testid="account-rule-vendor-clear"
                onClick={resetToAll}
              >
                {t('clearVendor')}
              </Button>
            )}
          </div>
          {open && (
            <div className="accounting-panel-reveal mt-1 max-h-48 overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm">
              {partiesError ? (
                <ErrorText>{errorMessage(partiesError)}</ErrorText>
              ) : (
                <>
                  {options.length > 0 ? (
                    <ul id={listId} role="listbox" aria-label={copy.results}>
                      {options.map((option, index) => {
                        const isActive = index === clampedActive;
                        return (
                          <li
                            key={option.id}
                            id={option.id}
                            role="option"
                            aria-selected={isActive}
                            className={cn(
                              'flex cursor-pointer items-center justify-between gap-2 rounded px-2.5 py-1.5 max-md:min-h-11',
                              isActive ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-muted',
                            )}
                            onMouseEnter={() => setActiveIndex(index)}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => pickOption(option)}
                          >
                            {option.kind === 'all' ? (
                              <span className="truncate font-medium">{option.label}</span>
                            ) : (
                              <>
                                <span className="min-w-0 truncate">{option.party.name}</span>
                                {option.party.taxCode && <span className="shrink-0 font-mono text-xs text-muted-foreground">{option.party.taxCode}</span>}
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : !partiesPending ? (
                    <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{copy.noMatch}</p>
                  ) : null}
                  {partiesPending && (
                    <p className="px-2.5 py-1.5 text-xs text-muted-foreground" role="status" aria-live="polite">
                      {copy.loading}
                    </p>
                  )}
                  {(matched.total > matched.items.length || serverTruncated) && (
                    <p
                      className="px-2.5 py-1 text-xs text-muted-foreground"
                      role="status"
                      aria-live="polite"
                      data-testid="account-rule-vendor-truncated"
                    >
                      {t('vendorMoreHint', { shown: matched.items.length })}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </Field>
  );
}

export function AddKeywordRuleDialog({
  rules,
  onCreated,
  onClose,
}: {
  rules: readonly CategorizationRule[];
  onCreated?: (vendorPartyId: string | null, direction: DocumentDirection) => void;
  onClose: () => void;
}) {
  const t = useTranslations('accountRules');
  const params = useOptionalRouteParams();
  const org = useQuery(orpc.org.get.queryOptions());
  const { slug, orgMatchesSlug } = resolveOrgMatchesSlug(params, org.data?.slug);
  // A keyword rule is learned for the entity chosen in the shell (#1280); scope accounts.list to that entity so Global/multi-entity COA matches.
  const entity = useChosenEntity();
  const accounts = useQuery({
    ...(entity.legalEntityId
      ? orpc.accounts.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } })
      : orpc.accounts.list.queryOptions()),
    enabled: entity.ready && orgMatchesSlug,
  });
  const chartStyle = detectChartStyle(accounts.data ?? []);
  const chartRegime = chartStyle === 'global' ? 'us_gaap' : undefined;
  const [direction, setDirection] = useState<DocumentDirection>('purchase');
  const [keyword, setKeyword] = useState('');
  const [selectedVendor, setSelectedVendor] = useState<SelectedVendor | null>(null);
  const [vendorQuery, setVendorQuery] = useState('');
  const [vendorError, setVendorError] = useState<string | null>(null);
  const [accountCode, setAccountCode] = useState('');
  const vendorInputRef = useRef<HTMLInputElement>(null);

  const scopeSlug = slug ?? '';
  const scopeEntityId = entity.legalEntityId ?? '';
  const [seenScope, setSeenScope] = useState(() => ({ slug: scopeSlug, legalEntityId: scopeEntityId }));
  if (seenScope.slug !== scopeSlug || seenScope.legalEntityId !== scopeEntityId) {
    setSeenScope({ slug: scopeSlug, legalEntityId: scopeEntityId });
    setDirection('purchase');
    setKeyword('');
    setSelectedVendor(null);
    setVendorQuery('');
    setVendorError(null);
    setAccountCode('');
  }

  const create = useMutation(
    orpc.accountRules.create.mutationOptions({
      onSuccess: (_data, variables) => {
        refresh();
        onCreated?.(variables.vendorPartyId ?? null, variables.direction ?? 'purchase');
        onClose();
      },
    }),
  );
  const vendorPartyId = selectedVendor?.id ?? null;
  // The same keyword already listed for the chosen direction and scope (the list is the chosen entity's), flagged while typed.
  const repeated = duplicateKeywordRule(rules, keyword, vendorPartyId, direction);
  const incomplete = !orgMatchesSlug || !entity.ready || !keyword.trim() || !accountCode;
  function handleDirectionChange(next: DocumentDirection) {
    setDirection(next);
    setVendorError(null);
    if (accountCode && isRevenueAccount(accountCode, chartRegime) !== (next === 'sale')) {
      setAccountCode('');
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!orgMatchesSlug || incomplete || repeated) return;
    if (selectedVendor === null && vendorQuery.trim() !== '') {
      if (direction === 'sale') setVendorError(t('customerPickRequired'));
      else setVendorError(t('vendorPickRequired'));
      vendorInputRef.current?.focus();
      return;
    }
    create.mutate({
      keyword: keyword.trim(),
      accountCode,
      direction,
      ...(vendorPartyId ? { vendorPartyId } : {}),
      legalEntityId: entity.legalEntityId,
    });
  }
  return (
    <FormDialog
      title={t('addTitle')}
      description={t('addHint')}
      busy={create.isPending}
      dirty={direction !== 'purchase' || keyword.trim() !== '' || accountCode !== '' || selectedVendor !== null || vendorQuery.trim() !== ''}
      submitLabel={t('add')}
      submitDisabled={incomplete || repeated !== null}
      onClose={onClose}
      onSubmit={submit}
    >
      <Field label={t('ruleDirection')}>
        {(control) => (
          <NativeSelect
            {...control}
            className="max-md:min-h-11"
            data-testid="account-rule-direction-select"
            value={direction}
            onChange={(e) => handleDirectionChange(e.target.value as DocumentDirection)}
          >
            <NativeSelectOption value="purchase">{t('directionPurchase')}</NativeSelectOption>
            <NativeSelectOption value="sale">{t('directionSale')}</NativeSelectOption>
          </NativeSelect>
        )}
      </Field>
      <Field label={t('keyword')}>
        {(control) => (
          <Input
            {...control}
            className="max-md:min-h-11"
            required
            maxLength={500}
            placeholder={direction === 'sale' ? t('keywordPlaceholderSale') : t('keywordPlaceholder')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        )}
      </Field>
      <VendorPicker
        direction={direction}
        selected={selectedVendor}
        query={vendorQuery}
        error={vendorError}
        inputRef={vendorInputRef}
        enabled={orgMatchesSlug}
        onSelect={(party) => {
          setSelectedVendor(party);
          setVendorError(null);
        }}
        onQueryChange={(next) => {
          setVendorQuery(next);
          setVendorError(null);
        }}
      />
      <DuplicateHint testId="keyword-rule-duplicate">
        {repeated
          ? selectedVendor
            ? t('duplicateForVendor', { keyword: repeated.matchText, vendor: selectedVendor.name, code: repeated.accountCode })
            : t('duplicate', { keyword: repeated.matchText, code: repeated.accountCode })
          : null}
      </DuplicateHint>
      <Field label={t('account')}>
        {(control) => (
          <NativeSelect {...control} required className="max-md:min-h-11" value={accountCode} onChange={(e) => setAccountCode(e.target.value)}>
            <NativeSelectOption value="">{t('pickAccount')}</NativeSelectOption>
            {/* Purchase rules allow expense/asset/inventory accounts; sales rules allow revenue accounts (#430, #1452). */}
            {(!orgMatchesSlug
              ? []
              : chartStyle === 'global'
                ? (accounts.data ?? []).filter((a) => a.active && isRevenueAccount(a.code, chartRegime) === (direction === 'sale'))
                : pickableAccounts(accounts.data ?? [], null, direction)
            ).map((a) => (
              <NativeSelectOption key={a.code} value={a.code}>
                {accountLabel(a)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormDialog>
  );
}

function RuleRow({ rule, canManage, orgMatchesSlug }: { rule: CategorizationRule; canManage: boolean; orgMatchesSlug: boolean }) {
  const t = useTranslations('accountRules');
  const tc = useTranslations('common');
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation(orpc.accountRules.remove.mutationOptions({ onSuccess: refresh }));
  const effectiveCanManage = canManage && orgMatchesSlug;
  const text = rule.label?.trim() || rule.matchText;
  const name = rule.confirmedBy ?? t('formerMember');
  const date = f.date(rule.confirmedAt);
  const invoice = rule.sourceDocument ? [rule.sourceDocument.series, rule.sourceDocument.number].filter(Boolean).join('/') : null;
  const partyLabel = rule.vendor ? rule.vendor.name : rule.direction === 'sale' ? t('allCustomers') : t('allVendors');
  return (
    <li className="py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-foreground">{text}</p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-subtle-foreground">
            <Badge
              variant={rule.direction === 'sale' ? 'secondary' : 'outline'}
              className="accounting-status-badge"
              data-testid="rule-direction"
            >
              {rule.direction === 'sale' ? t('directionSale') : t('directionPurchase')}
            </Badge>
            <Badge variant="secondary" className="accounting-status-badge">
              {rule.matchKind === 'description' ? t('kindDescription') : t('kindKeyword')}
            </Badge>
            <span data-testid="rule-vendor">{partyLabel}</span>
            <span aria-hidden>·</span>
            <span className="font-mono tabular-nums">{t('toAccount', { code: rule.accountCode })}</span>
            <span aria-hidden>·</span>
            <span className="tabular-nums" data-testid="rule-corrections">{rule.corrections === 0 ? t('correctionsNone') : t('corrections', { count: rule.corrections })}</span>
          </div>
          <p className="mt-1 text-xs tabular-nums text-subtle-foreground">{invoice ? t('learnedFrom', { name, date, invoice }) : t('addedBy', { name, date })}</p>
        </div>
        {effectiveCanManage && !confirming && (
          <Button
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={remove.isPending}
            onClick={() => setConfirming(true)}
            aria-label={t('removeOf', { rule: text })}
          >
            {t('remove')}
          </Button>
        )}
      </div>
      {effectiveCanManage && confirming && (
        <div className="accounting-panel-reveal mt-2 flex flex-wrap items-center gap-2" role="alert">
          <span className="text-sm text-foreground">{t('confirmRemove')}</span>
          <Button
            loading={remove.isPending}
            variant="destructive"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              if (!effectiveCanManage) return;
              remove.mutate({ id: rule.id });
            }}
          >
            {t('confirm')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={remove.isPending}
            onClick={() => setConfirming(false)}
          >
            {tc('cancel')}
          </Button>
        </div>
      )}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </li>
  );
}

export function AccountRulesCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('accountRules');
  const tf = useTranslations('financeRules');
  const params = useOptionalRouteParams();
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant guard: never query, render, mutate, or export another org's rules across a tenant switch.
  const { slug, orgMatchesSlug } = resolveOrgMatchesSlug(params, org.data?.slug);
  // The rules of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const activeEntityName = entity.entities?.find((item) => item.id === entity.legalEntityId)?.name ?? '';
  const rules = useQuery({
    ...orpc.accountRules.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && orgMatchesSlug,
  });
  const [adding, setAdding] = useState(false);
  const [directionFilter, setDirectionFilter] = useState<'' | DocumentDirection>('');
  const [vendorFilter, setVendorFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const directionFilterId = useId();
  const filterId = useId();
  const searchId = useId();
  const filterRef = useRef<HTMLSelectElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Synchronous render-time reset on [slug, entity.legalEntityId] so stale filters, search, or open dialogs never leak across tenant/entity switches.
  const scopeSlug = slug ?? '';
  const scopeEntityId = entity.legalEntityId ?? '';
  const scopeKey = `${scopeSlug}:${scopeEntityId}`;
  const [seenScope, setSeenScope] = useState(() => ({ slug: scopeSlug, legalEntityId: scopeEntityId }));
  const scopeChanged = seenScope.slug !== scopeSlug || seenScope.legalEntityId !== scopeEntityId;
  if (scopeChanged) {
    setSeenScope({ slug: scopeSlug, legalEntityId: scopeEntityId });
    setAdding(false);
    setDirectionFilter('');
    setVendorFilter('');
    setSearchQuery('');
    setExportedCount(null);
  }
  const effectiveAdding = scopeChanged ? false : adding;
  const effectiveDirectionFilter = scopeChanged ? '' : directionFilter;
  const effectiveVendorFilter = scopeChanged ? '' : vendorFilter;
  const effectiveSearchQuery = scopeChanged ? '' : searchQuery;
  const effectiveExportedCount = scopeChanged ? null : exportedCount;

  useEffect(() => {
    if (searchInputRef.current) searchInputRef.current.value = '';
  }, [scopeSlug, scopeEntityId]);

  const orgLoadError = !orgMatchesSlug && slug !== undefined && org.error ? org.error : null;
  const loading = orgLoadError ? false : !orgMatchesSlug || rules.isPending;
  const loadError = orgLoadError ?? (orgMatchesSlug ? rules.error : null);
  const allRules = orgMatchesSlug ? (rules.data ?? []) : [];
  const hasPurchase = allRules.some((r) => r.direction !== 'sale');
  const hasSale = allRules.some((r) => r.direction === 'sale');
  const directionFiltered = filterRulesByDirection(allRules, effectiveDirectionFilter);
  const { hasEveryVendor, vendors } = ruleVendorOptions(directionFiltered);
  const validFilter =
    effectiveVendorFilter === '' ||
    (effectiveVendorFilter === ACCOUNT_RULE_EVERY_VENDOR && hasEveryVendor) ||
    vendors.some((v) => v.partyId === effectiveVendorFilter)
      ? effectiveVendorFilter
      : '';
  const vendorFiltered = filterRulesByVendor(directionFiltered, validFilter);
  const filteredRules = filterAccountRulesBySearch(vendorFiltered, effectiveSearchQuery, {
    everyVendorLabel: t('allVendors'),
    everyCustomerLabel: t('allCustomers'),
  });

  const partyScope =
    effectiveDirectionFilter === 'sale' || (effectiveDirectionFilter === '' && !hasPurchase && hasSale)
      ? { filterLabel: t('filterCustomer'), sharedLabel: t('allCustomers'), emptyText: t('filteredEmptyCustomer') }
      : effectiveDirectionFilter === '' && hasPurchase && hasSale
        ? { filterLabel: t('filterParty'), sharedLabel: t('allParties'), emptyText: t('filteredEmptyParty') }
        : { filterLabel: t('filterVendor'), sharedLabel: t('allVendors'), emptyText: t('filteredEmpty') };

  const hasSearch = effectiveSearchQuery.trim() !== '';
  const hasActiveFilter = validFilter !== '' || effectiveDirectionFilter !== '' || hasSearch;
  const emptyText = hasSearch
    ? tf('search.empty')
    : validFilter === '' && effectiveDirectionFilter === 'sale'
      ? t('filteredEmptySale')
      : validFilter === '' && effectiveDirectionFilter === 'purchase'
        ? t('filteredEmptyPurchase')
        : partyScope.emptyText;

  // Clear stale vendor selection after deleting a party's last rule so it never reactivates later.
  useEffect(() => {
    if (!rules.isPending && validFilter !== vendorFilter) setVendorFilter(validFilter);
  }, [rules.isPending, validFilter, vendorFilter]);

  const clearFilter = () => {
    setDirectionFilter('');
    setVendorFilter('');
    setSearchQuery('');
    setExportedCount(null);
    if (searchInputRef.current) searchInputRef.current.value = '';
    filterRef.current?.focus();
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || rules.isPending || loadError) return;
    // Read live input value synchronously so export reflects the exact filter visible on screen.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : effectiveSearchQuery;
    const liveFiltered = filterAccountRulesBySearch(vendorFiltered, liveQuery, {
      everyVendorLabel: t('allVendors'),
      everyCustomerLabel: t('allCustomers'),
    });
    if (liveFiltered.length === 0) return;

    const csv = buildAccountRulesAuditCsv({
      orgSlug: slug,
      entityName: activeEntityName,
      rules: liveFiltered,
      labels: {
        headers: {
          orgSlug: tf('csv.headers.orgSlug'),
          entity: tf('csv.headers.entity'),
          ruleKind: tf('csv.headers.ruleKind'),
          direction: tf('csv.headers.direction'),
          matchPattern: tf('csv.headers.matchPattern'),
          partyScope: tf('csv.headers.partyScope'),
          accountCode: tf('csv.headers.accountCode'),
          corrections: tf('csv.headers.corrections'),
          confirmedBy: tf('csv.headers.confirmedBy'),
          confirmedAt: tf('csv.headers.confirmedAt'),
          sourceInvoice: tf('csv.headers.sourceInvoice'),
        },
        directionLabel: (dir) => (dir === 'sale' ? t('directionSale') : t('directionPurchase')),
        matchKindLabel: (kind) => (kind === 'description' ? tf('csv.kinds.accountDescription') : tf('csv.kinds.accountKeyword')),
        partyScopeLabel: (rule) => (rule.vendor ? rule.vendor.name : rule.direction === 'sale' ? t('allCustomers') : t('allVendors')),
        formerMemberLabel: t('formerMember'),
      },
    });
    const filename = accountRulesAuditCsvFilename({ orgSlug: slug, entityName: activeEntityName });
    if (downloadAccountingRulesCsv(filename, csv)) {
      setExportedCount(liveFiltered.length);
    }
  };

  const effectiveCanManage = canManage && orgMatchesSlug;

  return (
    <Card className="block p-4" role="region" aria-label={t('title')}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-muted-foreground">{t('title')}</p>
          <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
        </div>
        {!loading && !loadError && allRules.length > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 w-full shrink-0 sm:w-auto focus-visible:ring-2 focus-visible:ring-ring"
            disabled={!orgMatchesSlug || filteredRules.length === 0}
            aria-label={tf('csv.exportAccountRulesAria', { count: String(filteredRules.length) })}
            onClick={handleExportCsv}
            data-testid="account-rules-export-csv"
          >
            {tf('csv.export')}
          </Button>
        )}
      </div>
      {loading ? (
        <div className="mt-3 space-y-3" data-testid="account-rules-skeleton">
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-11 w-full rounded-md sm:w-36 md:h-8" />
            <Skeleton className="h-11 w-full rounded-md sm:w-48 md:h-8" />
          </div>
          <RowsSkeleton rows={5} className="mt-0" />
        </div>
      ) : loadError ? (
        <div className="accounting-panel-reveal mt-3">
          <ErrorText>{errorMessage(loadError)}</ErrorText>
        </div>
      ) : allRules.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('empty')}</p>
      ) : (
        <>
          <p className="sr-only" role="status" aria-live="polite" data-testid="account-rules-live-status">
            {effectiveExportedCount !== null
              ? `${t('title')}: ${filteredRules.length}/${allRules.length}. ${tf('csv.exportedStatus', { count: String(effectiveExportedCount) })}`
              : `${t('title')}: ${filteredRules.length}/${allRules.length}`}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Label htmlFor={directionFilterId} className="text-xs font-normal text-subtle-foreground">
              {t('filterDirection')}
            </Label>
            <NativeSelect
              id={directionFilterId}
              className="w-full max-md:min-h-11 sm:w-auto sm:max-w-xs focus-visible:ring-2 focus-visible:ring-ring"
              value={effectiveDirectionFilter}
              onChange={(e) => {
                setDirectionFilter(e.target.value as '' | DocumentDirection);
                setExportedCount(null);
              }}
              data-testid="account-rules-direction-filter"
            >
              <NativeSelectOption value="">{t('directionAll')}</NativeSelectOption>
              <NativeSelectOption value="purchase">{t('directionPurchase')}</NativeSelectOption>
              <NativeSelectOption value="sale">{t('directionSale')}</NativeSelectOption>
            </NativeSelect>
            <Label htmlFor={filterId} className="text-xs font-normal text-subtle-foreground">
              {partyScope.filterLabel}
            </Label>
            <NativeSelect
              ref={filterRef}
              id={filterId}
              className="w-full max-md:min-h-11 sm:w-auto sm:max-w-xs focus-visible:ring-2 focus-visible:ring-ring"
              value={validFilter}
              onChange={(e) => {
                setVendorFilter(e.target.value);
                setExportedCount(null);
              }}
              data-testid="account-rules-vendor-filter"
            >
              <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
              {hasEveryVendor && <NativeSelectOption value={ACCOUNT_RULE_EVERY_VENDOR}>{partyScope.sharedLabel}</NativeSelectOption>}
              {vendors.map((v) => (
                <NativeSelectOption key={v.partyId} value={v.partyId}>
                  {v.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <Label htmlFor={searchId} className="sr-only">
              {tf('search.accountRulesLabel')}
            </Label>
            <Input
              ref={searchInputRef}
              id={searchId}
              type="search"
              className="min-h-11 w-full sm:w-64 focus-visible:ring-2 focus-visible:ring-ring"
              placeholder={tf('search.accountRulesPlaceholder')}
              value={effectiveSearchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setExportedCount(null);
              }}
              data-testid="account-rules-search"
            />
            {hasActiveFilter && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                onClick={clearFilter}
                data-testid="account-rules-vendor-filter-clear"
              >
                {t('clearFilter')}
              </Button>
            )}
            {hasActiveFilter && filteredRules.length > 0 && (
              <span className="text-xs tabular-nums text-subtle-foreground" data-testid="account-rules-shown">
                {tf('search.shown', { shown: String(filteredRules.length), total: String(allRules.length) })}
              </span>
            )}
          </div>
          {filteredRules.length === 0 ? (
            <p className="accounting-panel-reveal mt-3 text-sm text-subtle-foreground" data-testid="account-rules-filtered-empty">
              {emptyText}
            </p>
          ) : (
            <div className="accounting-table-region accounting-entry-reveal -mx-1 px-1">
              <ul className="mt-3 divide-y">
                {filteredRules.map((r) => (
                  <RuleRow key={`${scopeKey}:${r.id}`} rule={r} canManage={effectiveCanManage} orgMatchesSlug={orgMatchesSlug} />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {effectiveCanManage && (
        <div className="mt-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setAdding(true)}
          >
            {t('addTitle')}
          </Button>
        </div>
      )}
      {effectiveCanManage && effectiveAdding && (
        <AddKeywordRuleDialog
          key={scopeKey}
          rules={allRules}
          onCreated={(createdVendorPartyId, createdDirection) => {
            if (effectiveDirectionFilter !== '' && effectiveDirectionFilter !== createdDirection) setDirectionFilter('');
            if (effectiveSearchQuery.trim() !== '') {
              setSearchQuery('');
              if (searchInputRef.current) searchInputRef.current.value = '';
            }
            if (validFilter === '') return;
            const matchesCurrentFilter = validFilter === ACCOUNT_RULE_EVERY_VENDOR ? createdVendorPartyId === null : createdVendorPartyId === validFilter;
            if (!matchesCurrentFilter) setVendorFilter('');
          }}
          onClose={() => setAdding(false)}
        />
      )}
    </Card>
  );
}
