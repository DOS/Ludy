// SPDX-License-Identifier: AGPL-3.0-only
// Counterparty contract lineage panel for Contract Vault (Slice 37, #7882).
// Groups contracts by external partner, displays master -> addendum/renewal/termination chains
// with latest effective terms highlighted, and provides quick actions (100% functional with AI off).
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  SignCounterpartyChain,
  SignCounterpartyGroup,
  SignCounterpartyLineageNode,
  SignEnvelopeStatus,
  SignFollowupRelationshipKind,
  SignRelationshipKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { formatDecimalMoneyDisplay } from '../../lib/sign-renewal-helpers.ts';

export interface CounterpartyCompareEnvelopeOption {
  readonly id: string;
  readonly title: string;
  readonly sourceFileId: string | null;
}

export interface SignCounterpartyLineagePanelProps {
  slug: string | undefined;
  canCreateFollowupFor: (item: Pick<SignCounterpartyLineageNode, 'sourceKind' | 'status'>) => boolean;
  onOpenEnvelope: (envelopeId: string) => void;
  onCreateFollowup: (input: {
    parentEnvelopeId: string;
    parentTitle: string;
    defaultRelationshipKind: SignFollowupRelationshipKind;
    parentEffectiveDate: string | null;
    defaultExpiryDate: string | null;
    defaultContractValue: string | null;
    defaultCurrency: string | null;
  }) => void;
  onCompareVersions: (input: {
    v1EnvelopeId: string;
    v2EnvelopeId: string;
    envelopes: readonly CounterpartyCompareEnvelopeOption[];
  }) => void;
}

const STATUS_BADGE_VARIANT: Record<
  SignEnvelopeStatus,
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
};

const DEPTH_INDENT_CLASSES: readonly string[] = [
  'pl-0',
  'pl-4 sm:pl-6',
  'pl-6 sm:pl-10',
  'pl-8 sm:pl-14',
];

export function buildCounterpartyComparePair(
  chain: SignCounterpartyChain,
): { v1EnvelopeId: string; v2EnvelopeId: string; envelopes: readonly CounterpartyCompareEnvelopeOption[] } | null {
  if (chain.nodes.length < 2) return null;
  const first = chain.nodes[0]!;
  const latest =
    chain.nodes.find((n) => n.id === chain.latestTerms.sourceEnvelopeId && n.id !== first.id) ??
    chain.nodes[chain.nodes.length - 1]!;
  if (first.id === latest.id) return null;
  return {
    v1EnvelopeId: first.id,
    v2EnvelopeId: latest.id,
    envelopes: chain.nodes.map((n) => ({
      id: n.id,
      title: n.title,
      sourceFileId: n.sourceFileId,
    })),
  };
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0 transition-transform', expanded && 'rotate-180')}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function relationshipLabelKey(
  kind: SignRelationshipKind | null,
  depth: number,
):
  | 'counterparties.kindMaster'
  | 'counterparties.kindAddendum'
  | 'counterparties.kindRenewal'
  | 'counterparties.kindRevision'
  | 'counterparties.kindTermination' {
  if (kind === 'addendum') return 'counterparties.kindAddendum';
  if (kind === 'renewal') return 'counterparties.kindRenewal';
  if (kind === 'revision') return 'counterparties.kindRevision';
  if (kind === 'termination') return 'counterparties.kindTermination';
  return depth === 0 ? 'counterparties.kindMaster' : 'counterparties.kindAddendum';
}

function formatNodeMoney(value: string | null, currency: string | null): string | null {
  return formatDecimalMoneyDisplay(value, currency);
}

export function SignCounterpartyLineagePanel({
  slug,
  canCreateFollowupFor,
  onOpenEnvelope,
  onCreateFollowup,
  onCompareVersions,
}: SignCounterpartyLineagePanelProps) {
  const t = useTranslations('sign');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const next = searchInput.trim();
    if (next.length === 0) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(next), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const trimmedSearch = debouncedSearch;

  const lineageQuery = useQuery({
    queryKey: ['sign', 'counterparty-lineage', slug, trimmedSearch],
    queryFn: () =>
      signApi.getCounterpartyLineage(trimmedSearch.length > 0 ? { search: trimmedSearch } : {}),
  });

  const groups = useMemo<readonly SignCounterpartyGroup[]>(
    () => lineageQuery.data?.groups ?? [],
    [lineageQuery.data],
  );

  const isGroupExpanded = (groupKey: string, index: number): boolean => {
    const override = expandedOverrides[groupKey];
    if (override !== undefined) return override;
    return trimmedSearch.length > 0 || groups.length === 1 || index === 0;
  };

  const toggleGroup = (groupKey: string, currentlyExpanded: boolean) => {
    setExpandedOverrides((prev) => ({
      ...prev,
      [groupKey]: !currentlyExpanded,
    }));
  };

  return (
    <section
      className="space-y-4 min-w-0"
      data-testid="sign-counterparty-lineage-panel"
      aria-label={t('tabs.counterparties')}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder={t('counterparties.searchPlaceholder')}
            aria-label={t('counterparties.searchPlaceholder')}
            className="min-h-11 w-full"
            data-testid="sign-counterparties-search"
          />
        </div>
        {searchInput.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11 shrink-0"
            onClick={() => setSearchInput('')}
          >
            {t('counterparties.clearSearch')}
          </Button>
        ) : null}
      </div>

      {lineageQuery.isLoading ? <TableSkeleton columns={3} rows={3} /> : null}
      {lineageQuery.isError ? <ErrorText>{errorMessage(lineageQuery.error)}</ErrorText> : null}

      {!lineageQuery.isLoading && !lineageQuery.isError && groups.length === 0 ? (
        <Empty
          title={trimmedSearch.length > 0 ? t('counterparties.emptySearchTitle') : t('counterparties.emptyTitle')}
          hint={trimmedSearch.length > 0 ? t('counterparties.emptySearchHint') : t('counterparties.emptyHint')}
        />
      ) : null}

      {!lineageQuery.isLoading && !lineageQuery.isError && groups.length > 0 ? (
        <div className="space-y-3">
          {lineageQuery.data?.truncated ? (
            <p className="text-xs text-muted-foreground">{t('counterparties.truncatedNotice')}</p>
          ) : null}

          {groups.map((group, groupIndex) => {
            const expanded = isGroupExpanded(group.counterpartyKey, groupIndex);
            return (
              <Card
                key={group.counterpartyKey}
                className="overflow-hidden border-border bg-card"
                data-testid={`counterparty-group-${group.counterpartyKey}`}
              >
                <div className="border-b border-border/60">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={
                      expanded
                        ? t('counterparties.collapsePartner', { name: group.displayName })
                        : t('counterparties.expandPartner', { name: group.displayName })
                    }
                    onClick={() => toggleGroup(group.counterpartyKey, expanded)}
                    className="flex min-h-11 w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid="counterparty-group-toggle"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="truncate text-sm font-semibold text-foreground">{group.displayName}</p>
                      {group.email ? (
                        <p className="truncate text-xs text-muted-foreground">{group.email}</p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary" className="text-xs">
                        {t('counterparties.totalContracts', { count: String(group.totalContracts) })}
                      </Badge>
                      <Badge variant="outline" className="text-xs">
                        {t('counterparties.activeCount', { count: String(group.activeCount) })}
                      </Badge>
                      {group.expiringCount > 0 ? (
                        <Badge variant="warning" className="text-xs">
                          {t('counterparties.expiringCount', { count: String(group.expiringCount) })}
                        </Badge>
                      ) : null}
                      <ChevronIcon expanded={expanded} />
                    </div>
                  </button>
                </div>

                {expanded ? (
                  <CardContent className="space-y-4 p-4">
                    {group.chains.map((chain) => {
                      const comparePair = buildCounterpartyComparePair(chain);
                      const latestMoney = formatNodeMoney(
                        chain.latestTerms.contractValue,
                        chain.latestTerms.currency,
                      );

                      return (
                        <div
                          key={chain.rootEnvelopeId}
                          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                          data-testid={`counterparty-chain-${chain.rootEnvelopeId}`}
                        >
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card px-3 py-2"
                            data-testid="counterparty-latest-terms"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge variant="success" className="text-xs">
                                  {t('counterparties.latestTermsBadge')}
                                </Badge>
                                {chain.latestTerms.isExpiringSoon ? (
                                  <Badge variant="warning" className="text-xs">
                                    {t('counterparties.statusExpiringSoon')}
                                  </Badge>
                                ) : null}
                                {chain.latestTerms.isExpired ? (
                                  <Badge variant="destructive" className="text-xs">
                                    {t('counterparties.statusExpired')}
                                  </Badge>
                                ) : null}
                                <span className="truncate text-xs font-medium text-foreground">
                                  {chain.latestTerms.sourceTitle}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                                {chain.latestTerms.expiryDate ? (
                                  <span>
                                    {t('counterparties.latestTermsExpiry', {
                                      date: chain.latestTerms.expiryDate,
                                    })}
                                  </span>
                                ) : null}
                                {latestMoney ? (
                                  <span className="font-medium text-foreground">
                                    {t('counterparties.latestTermsValue', { value: latestMoney })}
                                  </span>
                                ) : null}
                                {!chain.latestTerms.expiryDate && !latestMoney ? (
                                  <span>{t('counterparties.latestTermsNoDates')}</span>
                                ) : null}
                              </div>
                            </div>

                            {comparePair ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 shrink-0 text-xs"
                                onClick={() => onCompareVersions(comparePair)}
                                data-testid="counterparty-compare-versions"
                              >
                                {t('counterparties.compareVersions')}
                              </Button>
                            ) : null}
                          </div>

                          <ol className="space-y-2" aria-label={group.displayName}>
                            {chain.nodes.map((node) => {
                              const indentClass =
                                DEPTH_INDENT_CLASSES[Math.min(node.depth, DEPTH_INDENT_CLASSES.length - 1)]!;
                              const nodeMoney = formatNodeMoney(node.contractValue, node.currency);
                              const allowFollowup = canCreateFollowupFor(node);

                              return (
                                <li
                                  key={node.id}
                                  className={cn('min-w-0', indentClass)}
                                  data-testid={`counterparty-node-${node.id}`}
                                  data-depth={String(node.depth)}
                                >
                                  <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-card p-3 sm:flex-row sm:items-center sm:justify-between">
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <Badge
                                          variant={node.depth === 0 ? 'secondary' : 'outline'}
                                          className="text-xs"
                                        >
                                          {t(relationshipLabelKey(node.relationshipKind, node.depth))}
                                        </Badge>
                                        <Badge variant={STATUS_BADGE_VARIANT[node.status]} className="text-xs">
                                          {t(`status.${node.status}`)}
                                        </Badge>
                                      </div>
                                      <p className="break-words text-sm font-medium text-foreground">
                                        {node.title}
                                      </p>
                                      {node.expiryDate || nodeMoney ? (
                                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                                          {node.expiryDate ? (
                                            <span>
                                              {t('counterparties.latestTermsExpiry', { date: node.expiryDate })}
                                            </span>
                                          ) : null}
                                          {nodeMoney ? (
                                            <span>
                                              {t('counterparties.latestTermsValue', { value: nodeMoney })}
                                            </span>
                                          ) : null}
                                        </div>
                                      ) : null}
                                    </div>

                                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-11 text-xs"
                                        onClick={() => onOpenEnvelope(node.id)}
                                        data-testid={`counterparty-open-${node.id}`}
                                      >
                                        {t('counterparties.openEnvelope')}
                                      </Button>
                                      {allowFollowup ? (
                                        <>
                                          <Button
                                            type="button"
                                            variant="secondary"
                                            size="sm"
                                            className="min-h-11 text-xs"
                                            onClick={() =>
                                              onCreateFollowup({
                                                parentEnvelopeId: node.id,
                                                parentTitle: node.title,
                                                defaultRelationshipKind: 'renewal',
                                                parentEffectiveDate: node.effectiveDate,
                                                defaultExpiryDate: node.expiryDate,
                                                defaultContractValue: node.contractValue,
                                                defaultCurrency: node.currency,
                                              })
                                            }
                                            data-testid={`counterparty-renewal-${node.id}`}
                                          >
                                            {t('counterparties.createRenewal')}
                                          </Button>
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            className="min-h-11 text-xs"
                                            onClick={() =>
                                              onCreateFollowup({
                                                parentEnvelopeId: node.id,
                                                parentTitle: node.title,
                                                defaultRelationshipKind: 'addendum',
                                                parentEffectiveDate: node.effectiveDate,
                                                defaultExpiryDate: node.expiryDate,
                                                defaultContractValue: node.contractValue,
                                                defaultCurrency: node.currency,
                                              })
                                            }
                                            data-testid={`counterparty-addendum-${node.id}`}
                                          >
                                            {t('counterparties.createAddendum')}
                                          </Button>
                                        </>
                                      ) : null}
                                    </div>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        </div>
                      );
                    })}
                  </CardContent>
                ) : null}
              </Card>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
