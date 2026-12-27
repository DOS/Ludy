// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line rules in Settings (issue #2402): which party a bank statement line's words point at, learned when an approver
// chose the party of a bank line's voucher by hand. Each row names the party, who confirmed it, when, and the voucher that taught
// it; the words themselves are never kept (only a keyed hash), so none is shown. Owners and admins remove a rule; every role
// reads them. The server enforces every rule; the screen only offers what can succeed and shows the server's reason otherwise.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankPartyRule } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  bankPartyRulesAuditCsvFilename,
  buildBankPartyRulesAuditCsv,
  downloadAccountingRulesCsv,
  filterBankPartyRulesBySearch,
  resolveOrgMatchesSlug,
} from '../lib/accounting-rules-csv.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { SETTINGS_CARD } from './settings/tabs.ts';

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.bankPartyRules.list.key() });

function useOptionalRouteParams(): { slug?: unknown } | undefined {
  try {
    return useParams({ strict: false }) as { slug?: unknown } | undefined;
  } catch {
    return undefined;
  }
}

function RuleRow({ rule, canManage, orgMatchesSlug }: { rule: BankPartyRule; canManage: boolean; orgMatchesSlug: boolean }) {
  const t = useTranslations('bankRules');
  const tc = useTranslations('common');
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation(orpc.bankPartyRules.remove.mutationOptions({ onSuccess: refresh }));
  const effectiveCanManage = canManage && orgMatchesSlug;
  const name = rule.confirmedBy ?? t('formerMember');
  return (
    <li className="py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-foreground tabular-nums">
            {rule.kind === 'account'
              ? rule.accountMask !== null
                ? t('forPartyAccountMasked', { party: rule.party.name, mask: rule.accountMask })
                : t('forPartyAccount', { party: rule.party.name })
              : t('forParty', { party: rule.party.name })}
          </p>
          <p className="mt-1 text-xs tabular-nums text-subtle-foreground">{t('learnedFrom', { name, date: f.date(rule.confirmedAt), code: rule.voucher.code })}</p>
        </div>
        {effectiveCanManage && !confirming && (
          <Button
            variant="ghost"
            size="sm"
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={remove.isPending}
            onClick={() => setConfirming(true)}
            aria-label={t('removeOf', { party: rule.party.name })}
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
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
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
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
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

export function BankPartyRulesCard({ canManage, embedded = false }: { canManage: boolean; embedded?: boolean }) {
  const t = useTranslations('bankRules');
  const tf = useTranslations('financeRules');
  const headingId = useId();
  const searchId = useId();
  const { hash } = useLocation();
  const params = useOptionalRouteParams();
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed tenant guard: never query, render, mutate, or export another org's rules across a tenant switch.
  const { slug, orgMatchesSlug } = resolveOrgMatchesSlug(params, org.data?.slug);
  // The rules of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const activeEntityName = entity.entities?.find((item) => item.id === entity.legalEntityId)?.name ?? '';
  const rules = useQuery({
    ...orpc.bankPartyRules.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && orgMatchesSlug,
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [exportedCount, setExportedCount] = useState<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Synchronous render-time reset on [slug, entity.legalEntityId] so stale search or inline confirmations never leak across tenant/entity switches.
  const scopeSlug = slug ?? '';
  const scopeEntityId = entity.legalEntityId ?? '';
  const scopeKey = `${scopeSlug}:${scopeEntityId}`;
  const [seenScope, setSeenScope] = useState(() => ({ slug: scopeSlug, legalEntityId: scopeEntityId }));
  const scopeChanged = seenScope.slug !== scopeSlug || seenScope.legalEntityId !== scopeEntityId;
  if (scopeChanged) {
    setSeenScope({ slug: scopeSlug, legalEntityId: scopeEntityId });
    setSearchQuery('');
    setExportedCount(null);
  }
  const effectiveSearchQuery = scopeChanged ? '' : searchQuery;
  const effectiveExportedCount = scopeChanged ? null : exportedCount;

  useEffect(() => {
    if (searchInputRef.current) searchInputRef.current.value = '';
  }, [scopeSlug, scopeEntityId]);

  const kindLabel = (kind: BankPartyRule['kind']) =>
    kind === 'account' ? tf('csv.kinds.bankPartyAccount') : tf('csv.kinds.bankPartyText');

  const orgLoadError = !orgMatchesSlug && slug !== undefined && org.error ? org.error : null;
  const loading = orgLoadError ? false : !orgMatchesSlug || rules.isPending;
  const loadError = orgLoadError ?? (orgMatchesSlug ? rules.error : null);
  const scopedRules = orgMatchesSlug ? rules.data : undefined;
  const filteredRules = scopedRules ? filterBankPartyRulesBySearch(scopedRules, effectiveSearchQuery, { kindLabel }) : [];
  const hasSearch = effectiveSearchQuery.trim() !== '';
  const initialOpen = hash === `#${SETTINGS_CARD.bankPartyRules}`;

  const clearSearch = () => {
    setSearchQuery('');
    setExportedCount(null);
    if (searchInputRef.current) {
      searchInputRef.current.value = '';
      searchInputRef.current.focus();
    }
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || !scopedRules || rules.isPending || loadError) return;
    // Read live input value synchronously so export reflects the exact filter visible on screen.
    const liveQuery = searchInputRef.current ? searchInputRef.current.value : effectiveSearchQuery;
    const liveFiltered = filterBankPartyRulesBySearch(scopedRules, liveQuery, { kindLabel });
    if (liveFiltered.length === 0) return;

    const csv = buildBankPartyRulesAuditCsv({
      orgSlug: slug,
      entityName: activeEntityName,
      rules: liveFiltered,
      labels: {
        headers: {
          orgSlug: tf('csv.headers.orgSlug'),
          entity: tf('csv.headers.entity'),
          ruleKind: tf('csv.headers.ruleKind'),
          partyName: tf('csv.headers.partyName'),
          maskedAccount: tf('csv.headers.maskedAccount'),
          confirmedBy: tf('csv.headers.confirmedBy'),
          confirmedAt: tf('csv.headers.confirmedAt'),
          voucherCode: tf('csv.headers.voucherCode'),
        },
        ruleKindLabel: kindLabel,
        formerMemberLabel: t('formerMember'),
      },
    });
    const filename = bankPartyRulesAuditCsvFilename({ orgSlug: slug, entityName: activeEntityName });
    if (downloadAccountingRulesCsv(filename, csv)) {
      setExportedCount(liveFiltered.length);
    }
  };

  const content = (
    <DisclosureCard
      defaultOpen={initialOpen}
      title={<span id={headingId}>{t('title')}</span>}
      badge={scopedRules ? <span className="accounting-status-badge text-xs tabular-nums text-subtle-foreground">{t('count', { count: scopedRules.length })}</span> : undefined}
      className={embedded ? 'border-0 rounded-none bg-transparent' : undefined}
      data-testid="bank-party-rules-details"
    >
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      {scopedRules && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="bank-party-rules-live-status">
          {effectiveExportedCount !== null
            ? `${t('title')}: ${filteredRules.length}/${scopedRules.length}. ${tf('csv.exportedStatus', { count: String(effectiveExportedCount) })}`
            : hasSearch
              ? `${t('title')}: ${filteredRules.length}/${scopedRules.length}`
              : `${t('title')}: ${t('count', { count: scopedRules.length })}`}
        </p>
      )}
      {loading ? (
        <div className="mt-3" data-testid="bank-party-rules-skeleton">
          <RowsSkeleton rows={4} className="mt-0 accounting-shimmer" />
        </div>
      ) : loadError ? (
        <div className="accounting-panel-reveal mt-3">
          <ErrorText>{errorMessage(loadError)}</ErrorText>
        </div>
      ) : !scopedRules || scopedRules.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('empty')}</p>
      ) : (
        <>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <Label htmlFor={searchId} className="sr-only">
                {tf('search.bankPartyRulesLabel')}
              </Label>
              <Input
                ref={searchInputRef}
                id={searchId}
                type="search"
                className="min-h-11 w-full sm:max-w-xs focus-visible:ring-2 focus-visible:ring-ring"
                placeholder={tf('search.bankPartyRulesPlaceholder')}
                value={effectiveSearchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setExportedCount(null);
                }}
                data-testid="bank-party-rules-search"
              />
              {hasSearch && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 shrink-0 focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={tf('search.clearBankPartyRulesAria')}
                  onClick={clearSearch}
                  data-testid="bank-party-rules-search-clear"
                >
                  {tf('search.clear')}
                </Button>
              )}
              {hasSearch && filteredRules.length > 0 && (
                <span className="text-xs tabular-nums text-subtle-foreground" data-testid="bank-party-rules-shown">
                  {tf('search.shown', { shown: String(filteredRules.length), total: String(scopedRules.length) })}
                </span>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 w-full shrink-0 sm:w-auto focus-visible:ring-2 focus-visible:ring-ring"
              disabled={!orgMatchesSlug || filteredRules.length === 0}
              aria-label={tf('csv.exportBankPartyRulesAria', { count: String(filteredRules.length) })}
              onClick={handleExportCsv}
              data-testid="bank-party-rules-export-csv"
            >
              {tf('csv.export')}
            </Button>
          </div>
          {filteredRules.length === 0 ? (
            <p className="accounting-panel-reveal mt-3 text-sm text-subtle-foreground" data-testid="bank-party-rules-filtered-empty">
              {tf('search.empty')}
            </p>
          ) : (
            <div className="accounting-table-region accounting-entry-reveal -mx-1 px-1">
              <ul className="mt-3 divide-y">
                {filteredRules.map((rule) => (
                  <RuleRow key={`${scopeKey}:${rule.id}`} rule={rule} canManage={canManage} orgMatchesSlug={orgMatchesSlug} />
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </DisclosureCard>
  );
  return (
    <section aria-labelledby={headingId} data-testid="bank-party-rules-card">
      {content}
    </section>
  );
}
