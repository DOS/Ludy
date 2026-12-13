// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 16 Package BF / Slice 69 (#8285): Inspectable Counterparty Contract Dossier dialog
// with multi-currency rollup, formula-safe CSV export, printable 1-page dossier, and optional Vy brief
// gated via useAiAvailability('sign') + AiActionButton (100% functional with AI off).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignCounterpartyChain,
  SignCounterpartyLineageNode,
  SignFollowupRelationshipKind,
  SignRelationshipKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../ai-action-button.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  buildCounterpartyDossierCsv,
  buildCounterpartyDossierPrintHtml,
  buildDeterministicCounterpartyBrief,
  counterpartyDossierCsvFilename,
  counterpartyDossierPrintFilename,
  downloadCounterpartyDossierCsv,
  formatCounterpartyBriefCopyText,
  formatDossierDateDisplay,
  formatDossierMoney,
  openPrintableCounterpartyDossier,
  verifyScopedVyBrief,
  type CounterpartyCurrencyTotal,
  type CounterpartyDossierRecord,
  type CounterpartyReceivableStatus,
  type DossierLocale,
} from '../../lib/sign-counterparty-dossier.ts';
import { toast } from '../../lib/toast.ts';

export interface DossierCompareEnvelopeOption {
  readonly id: string;
  readonly title: string;
  readonly sourceFileId: string | null;
}

export interface SignCounterpartyDossierContentProps {
  readonly dossier: CounterpartyDossierRecord;
  readonly orgLabel: string;
  readonly todayYmd: string;
  readonly receivablesCoverageNote?: string | null | undefined;
  readonly canCreateFollowupFor: (
    item: Pick<SignCounterpartyLineageNode, 'sourceKind' | 'status'>,
  ) => boolean;
  readonly onOpenEnvelope: (envelopeId: string) => void;
  readonly onCreateFollowup: (input: {
    parentEnvelopeId: string;
    parentTitle: string;
    defaultRelationshipKind: SignFollowupRelationshipKind;
    parentEffectiveDate: string | null;
    defaultExpiryDate: string | null;
    defaultContractValue: string | null;
    defaultCurrency: string | null;
  }) => void;
  readonly onCompareVersions: (input: {
    v1EnvelopeId: string;
    v2EnvelopeId: string;
    envelopes: readonly DossierCompareEnvelopeOption[];
  }) => void;
  readonly onCloseAfterNavigate?: () => void;
}

export interface SignCounterpartyDossierPanelProps extends SignCounterpartyDossierContentProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

const ENVELOPE_STATUS_VARIANT: Readonly<
  Record<
    SignCounterpartyLineageNode['status'],
    'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
  >
> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
};

const RECEIVABLE_STATUS_VARIANT: Readonly<
  Record<CounterpartyReceivableStatus, 'destructive' | 'warning' | 'secondary' | 'success' | 'outline'>
> = {
  overdue: 'destructive',
  reported_paid: 'warning',
  due_soon: 'warning',
  pending: 'secondary',
  paid: 'success',
  waived: 'outline',
};

function resolveRelationshipKey(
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

function buildChainComparePair(chain: SignCounterpartyChain): {
  v1EnvelopeId: string;
  v2EnvelopeId: string;
  envelopes: readonly DossierCompareEnvelopeOption[];
} | null {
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

async function copyTextSafe(text: string, okMsg: string, errMsg: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(errMsg, 'error');
      return;
    }
    await navigator.clipboard.writeText(text);
    toast(okMsg, 'success');
  } catch {
    toast(errMsg, 'error');
  }
}

function CurrencyTotalsBadges({
  totals,
  locale,
  variant = 'outline',
  emptyLabel,
}: {
  readonly totals: readonly CounterpartyCurrencyTotal[];
  readonly locale: DossierLocale;
  readonly variant?: 'outline' | 'secondary' | 'destructive' | 'warning' | 'success';
  readonly emptyLabel: string;
}) {
  if (totals.length === 0) {
    return <span className="text-xs text-muted-foreground">{emptyLabel}</span>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {totals.map((entry) => (
        <Badge key={entry.currency} variant={variant} className="font-mono text-xs tabular-nums">
          {formatDossierMoney(entry.decimal, entry.currency, locale)}
        </Badge>
      ))}
    </div>
  );
}

function VyCounterpartyBriefAction({
  isPending,
  onAskVy,
}: {
  readonly isPending: boolean;
  readonly onAskVy: () => void;
}) {
  const t = useTranslations('sign.counterpartyDossier');
  const aiAvailability = useAiAvailability('sign');
  const isAiBlocked = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';

  return (
    <div className="flex flex-wrap items-center gap-2">
      <AiActionButton
        aiModule="sign"
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11 text-xs"
        loading={isPending}
        disabled={isPending}
        onClick={onAskVy}
        data-testid="counterparty-dossier-ask-vy"
      >
        {isPending ? t('askingVyButton') : t('askVyButton')}
      </AiActionButton>
      {isAiBlocked ? (
        <span className="text-xs text-muted-foreground" data-testid="counterparty-dossier-ai-off-hint">
          {t('vyFallbackOff')}
        </span>
      ) : null}
    </div>
  );
}

interface VyBriefRequest {
  readonly orgLabel: string;
  readonly counterpartyKey: string;
  readonly scopeKey: string;
  readonly displayName: string;
  readonly locale: DossierLocale;
  readonly envelopeIds: ReadonlySet<string>;
}

export function SignCounterpartyDossierContent({
  dossier,
  orgLabel,
  todayYmd,
  receivablesCoverageNote,
  canCreateFollowupFor,
  onOpenEnvelope,
  onCreateFollowup,
  onCompareVersions,
  onCloseAfterNavigate,
}: SignCounterpartyDossierContentProps) {
  const t = useTranslations('sign');
  const td = useTranslations('sign.counterpartyDossier');
  const localeRaw = useLocale();
  const locale: DossierLocale = localeRaw === 'en' ? 'en' : 'vi';

  const dossierEnvelopeIds = useMemo(
    () => new Set(dossier.contracts.map((row) => row.node.id)),
    [dossier.contracts],
  );
  const dossierScopeKey = useMemo(
    () => Array.from(dossierEnvelopeIds).sort().join(','),
    [dossierEnvelopeIds],
  );

  const [vyLines, setVyLines] = useState<readonly string[] | null>(null);
  const [vyNotice, setVyNotice] = useState<'off' | 'empty' | 'out_of_scope' | 'error' | null>(null);
  const activeTargetRef = useRef({
    orgLabel,
    counterpartyKey: dossier.counterpartyKey,
    scopeKey: dossierScopeKey,
    locale,
  });
  activeTargetRef.current = {
    orgLabel,
    counterpartyKey: dossier.counterpartyKey,
    scopeKey: dossierScopeKey,
    locale,
  };

  useEffect(() => {
    setVyLines(null);
    setVyNotice(null);
  }, [orgLabel, dossier.counterpartyKey, dossierScopeKey, locale]);

  const deterministicBrief = useMemo(
    () => buildDeterministicCounterpartyBrief(dossier, locale),
    [dossier, locale],
  );

  const isReceivablesLoading = dossier.receivablesState === 'loading';
  const isReceivablesUnavailable = dossier.receivablesState === 'unavailable';
  const finLoaded = !isReceivablesLoading && !isReceivablesUnavailable;

  const effectiveCoverageNote =
    receivablesCoverageNote ??
    (isReceivablesLoading
      ? td('receivablesLoadingNotice')
      : isReceivablesUnavailable
        ? td('receivablesUnavailableNotice')
        : dossier.receivablesState === 'partial'
          ? td('receivablesPartialNotice')
          : null);

  // Only offer Vy vault summary when this counterparty has completed contracts,
  // and always pass status: 'completed' so org-wide portfolio totals never enter Vy's context.
  const canAskVy = typeof signApi.askVault === 'function' && dossier.completedCount > 0;

  const vyMutation = useMutation({
    mutationFn: async (req: VyBriefRequest) => {
      const safeDisplayName = req.displayName.replace(/[\r\n"]+/g, ' ').trim().slice(0, 120);
      const prompt =
        req.locale === 'en'
          ? `Summarize completed contracts, upcoming renewals, and key obligations strictly for counterparty "${safeDisplayName}" as 3 concise numbered points formatted "1) ... 2) ... 3) ...".`
          : `Tóm tắt các hợp đồng đã hoàn tất, hạn gia hạn và nghĩa vụ chính chỉ riêng của đối tác "${safeDisplayName}" thành đúng 3 ý đánh số dạng "1) ... 2) ... 3) ...".`;
      return signApi.askVault({
        question: prompt.slice(0, 500),
        status: 'completed',
        limit: 10,
      });
    },
    onSuccess: (res, req) => {
      if (
        activeTargetRef.current.orgLabel !== req.orgLabel ||
        activeTargetRef.current.counterpartyKey !== req.counterpartyKey ||
        activeTargetRef.current.scopeKey !== req.scopeKey ||
        activeTargetRef.current.locale !== req.locale
      ) {
        return;
      }
      if (res.ai === 'used') {
        const verified = verifyScopedVyBrief(res, req.envelopeIds);
        if (verified.status === 'ok') {
          setVyLines(verified.lines);
          setVyNotice(null);
          return;
        }
        setVyLines(null);
        setVyNotice(verified.status === 'out_of_scope' ? 'out_of_scope' : 'empty');
        return;
      }
      setVyLines(null);
      if (res.ai === 'off' || res.ai === 'budget') {
        setVyNotice('off');
      } else if (res.ai === 'empty' || res.ai === 'no_matches') {
        setVyNotice('empty');
      } else {
        setVyNotice('error');
      }
    },
    onError: (_err, req) => {
      if (
        activeTargetRef.current.orgLabel !== req.orgLabel ||
        activeTargetRef.current.counterpartyKey !== req.counterpartyKey ||
        activeTargetRef.current.scopeKey !== req.scopeKey ||
        activeTargetRef.current.locale !== req.locale
      ) {
        return;
      }
      setVyLines(null);
      setVyNotice('error');
    },
  });

  const activeBriefSource: 'deterministic' | 'ai' =
    vyLines && vyLines.length > 0 ? 'ai' : 'deterministic';
  const activeBriefLines = activeBriefSource === 'ai' && vyLines ? vyLines : deterministicBrief;

  const chainByRootId = useMemo(() => {
    const map = new Map<string, SignCounterpartyChain>();
    for (const chain of dossier.group.chains) {
      map.set(chain.rootEnvelopeId, chain);
    }
    return map;
  }, [dossier.group.chains]);

  const handlePrint = () => {
    if (isReceivablesLoading) return;
    const printInput = {
      dossier,
      orgLabel,
      locale,
      generatedAtIso: `${todayYmd}T00:00:00.000Z`,
      briefLines: activeBriefLines,
      briefSource: activeBriefSource,
      receivablesCoverageNote: effectiveCoverageNote,
    };
    // The blob: tab inherits the app's CSP, so it gets no inline <style> (#8426); the download keeps it.
    const tabHtml = buildCounterpartyDossierPrintHtml({ ...printInput, target: 'tab' });
    const fileHtml = buildCounterpartyDossierPrintHtml({ ...printInput, target: 'file', stylesheetHrefs: [] });
    const opened = openPrintableCounterpartyDossier(
      tabHtml,
      counterpartyDossierPrintFilename(todayYmd, dossier.displayName),
      fileHtml,
    );
    toast(opened ? td('printOpenedToast') : td('printFallbackToast'), 'success');
  };

  const handleExportCsv = () => {
    if (isReceivablesLoading) return;
    const csv = buildCounterpartyDossierCsv([dossier], locale);
    downloadCounterpartyDossierCsv(
      counterpartyDossierCsvFilename(todayYmd, dossier.displayName),
      csv,
    );
    toast(td('exportCsvSuccess', { count: '1' }), 'success');
  };

  const handleCopyBrief = () => {
    const text = formatCounterpartyBriefCopyText(
      dossier,
      activeBriefLines,
      locale,
      activeBriefSource,
    );
    void copyTextSafe(text, td('briefCopySuccess'), td('briefCopyError'));
  };

  return (
    <div className="space-y-4 min-w-0" data-testid="sign-counterparty-dossier-content">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          disabled={isReceivablesLoading}
          data-testid="counterparty-dossier-print-btn"
          onClick={handlePrint}
        >
          {td('printDossierButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 text-xs"
          disabled={isReceivablesLoading}
          data-testid="counterparty-dossier-csv-btn"
          onClick={handleExportCsv}
        >
          {td('exportCsvPartnerButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-11 text-xs"
          data-testid="counterparty-dossier-copy-brief-btn"
          onClick={handleCopyBrief}
        >
          {td('briefCopyButton')}
        </Button>
      </div>

      {dossier.lineageTruncated ? (
        <p
          data-testid="counterparty-dossier-lineage-truncated"
          className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          {td('lineageTruncatedBanner')}
        </p>
      ) : null}

      {effectiveCoverageNote ? (
        <p
          data-testid="counterparty-dossier-coverage-notice"
          className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          {effectiveCoverageNote}
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="counterparty-dossier-kpis">
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="text-xs text-muted-foreground">{td('kpiTotalContracts')}</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
            {String(dossier.totalContracts)}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="text-xs text-muted-foreground">{td('kpiActiveContracts')}</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
            {String(dossier.activeCount)}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="text-xs text-muted-foreground">{td('kpiExpiringExpired')}</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
            {`${String(dossier.expiringCount)} / ${String(dossier.expiredCount)}`}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3">
          <p className="text-xs text-muted-foreground">{td('kpiOverdueItems')}</p>
          <p className="mt-1 text-base font-semibold tabular-nums text-foreground">
            {finLoaded ? String(dossier.overdueItemCount) : '-'}
          </p>
        </div>
      </div>

      <section
        aria-label={td('financialHeading')}
        data-testid="counterparty-dossier-financial-rollup"
        className="space-y-2 rounded-lg border border-border bg-card p-3"
      >
        <h3 className="text-xs font-semibold text-foreground">{td('financialHeading')}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1 rounded-md border border-border/70 bg-muted/20 p-2.5">
            <p className="text-xs text-muted-foreground">{td('finContractValue')}</p>
            <CurrencyTotalsBadges
              totals={dossier.contractValuesByCurrency}
              locale={locale}
              variant="outline"
              emptyLabel={td('noFinancialValue')}
            />
          </div>
          <div className="space-y-1 rounded-md border border-border/70 bg-muted/20 p-2.5">
            <p className="text-xs text-muted-foreground">{td('finOutstanding')}</p>
            <CurrencyTotalsBadges
              totals={finLoaded ? dossier.outstandingReceivablesByCurrency : []}
              locale={locale}
              variant="secondary"
              emptyLabel={
                isReceivablesLoading
                  ? td('receivablesLoadingValue')
                  : isReceivablesUnavailable
                    ? td('receivablesUnavailableValue')
                    : td('noFinancialValue')
              }
            />
          </div>
          <div className="space-y-1 rounded-md border border-border/70 bg-muted/20 p-2.5">
            <p className="text-xs text-muted-foreground">{td('finOverdue')}</p>
            <CurrencyTotalsBadges
              totals={finLoaded ? dossier.overdueReceivablesByCurrency : []}
              locale={locale}
              variant="destructive"
              emptyLabel={
                isReceivablesLoading
                  ? td('receivablesLoadingValue')
                  : isReceivablesUnavailable
                    ? td('receivablesUnavailableValue')
                    : td('noFinancialValue')
              }
            />
          </div>
          <div className="space-y-1 rounded-md border border-border/70 bg-muted/20 p-2.5">
            <p className="text-xs text-muted-foreground">{td('finCollected')}</p>
            <CurrencyTotalsBadges
              totals={finLoaded ? dossier.paidReceivablesByCurrency : []}
              locale={locale}
              variant="success"
              emptyLabel={
                isReceivablesLoading
                  ? td('receivablesLoadingValue')
                  : isReceivablesUnavailable
                    ? td('receivablesUnavailableValue')
                    : td('noFinancialValue')
              }
            />
          </div>
        </div>
      </section>

      <section
        aria-label={td('briefHeading')}
        data-testid="counterparty-dossier-brief"
        className="space-y-2 rounded-lg border border-border bg-card p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">{td('briefHeading')}</h3>
            <Badge
              variant={activeBriefSource === 'ai' ? 'warning' : 'secondary'}
              className="text-xs"
            >
              {activeBriefSource === 'ai' ? td('briefVyBadge') : td('briefStandardBadge')}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {activeBriefSource === 'ai' ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 text-xs"
                onClick={() => setVyLines(null)}
              >
                {td('useStandardBriefButton')}
              </Button>
            ) : null}
            {canAskVy ? (
              <VyCounterpartyBriefAction
                isPending={vyMutation.isPending}
                onAskVy={() =>
                  vyMutation.mutate({
                    orgLabel,
                    counterpartyKey: dossier.counterpartyKey,
                    scopeKey: dossierScopeKey,
                    displayName: dossier.displayName,
                    locale,
                    envelopeIds: dossierEnvelopeIds,
                  })
                }
              />
            ) : null}
          </div>
        </div>

        {activeBriefSource === 'ai' ? (
          <p className="text-xs text-muted-foreground">{td('briefVyReviewNote')}</p>
        ) : null}

        {vyNotice ? (
          <p className="text-xs text-muted-foreground" data-testid="counterparty-dossier-vy-notice">
            {vyNotice === 'off'
              ? td('vyFallbackOff')
              : vyNotice === 'out_of_scope'
                ? td('vyFallbackOutOfScope')
                : vyNotice === 'empty'
                  ? td('vyFallbackEmpty')
                  : td('vyFallbackError')}
          </p>
        ) : null}

        <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
          {activeBriefLines.map((line, index) => (
            <li key={`${activeBriefSource}-${String(index)}`}>{line}</li>
          ))}
        </ul>
      </section>

      <section aria-label={td('contractsHeading', { count: String(dossier.contracts.length) })} className="space-y-2">
        <h3 className="text-xs font-semibold text-foreground">
          {td('contractsHeading', { count: String(dossier.contracts.length) })}
        </h3>
        <div className="min-w-0 overflow-x-auto rounded-md border border-border">
          <Table className="min-w-[600px]">
            <TableHeader>
              <TableRow>
                <TableHead>{td('colContract')}</TableHead>
                <TableHead>{td('colKind')}</TableHead>
                <TableHead>{td('colStatus')}</TableHead>
                <TableHead>{td('colExpiry')}</TableHead>
                <TableHead className="text-right">{td('colValue')}</TableHead>
                <TableHead className="text-right">{td('colActions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {dossier.contracts.map((row) => {
                const chain = chainByRootId.get(row.chainRootId);
                const comparePair = chain && row.isLatestTerms ? buildChainComparePair(chain) : null;
                const allowFollowup = canCreateFollowupFor(row.node);
                const valueLabel = row.node.contractValue
                  ? formatDossierMoney(row.node.contractValue, row.node.currency, locale)
                  : '-';

                return (
                  <TableRow key={row.node.id} data-testid={`dossier-contract-row-${row.node.id}`}>
                    <TableCell className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-words text-xs font-medium text-foreground">
                          {row.node.title}
                        </span>
                        {row.isLatestTerms ? (
                          <Badge variant="success" className="text-xs">
                            {t('counterparties.latestTermsBadge')}
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={row.node.depth === 0 ? 'secondary' : 'outline'} className="text-xs">
                        {t(resolveRelationshipKey(row.node.relationshipKind, row.node.depth))}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant={ENVELOPE_STATUS_VARIANT[row.node.status]} className="text-xs">
                        {t(`statuses.${row.node.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                      {formatDossierDateDisplay(row.node.expiryDate)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right font-mono text-xs tabular-nums text-foreground">
                      {valueLabel}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 text-xs"
                          onClick={() => {
                            onOpenEnvelope(row.node.id);
                            onCloseAfterNavigate?.();
                          }}
                        >
                          {t('counterparties.openEnvelope')}
                        </Button>
                        {allowFollowup ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="min-h-11 text-xs"
                            onClick={() => {
                              onCreateFollowup({
                                parentEnvelopeId: row.node.id,
                                parentTitle: row.node.title,
                                defaultRelationshipKind: 'renewal',
                                parentEffectiveDate: row.node.effectiveDate,
                                defaultExpiryDate: row.node.expiryDate,
                                defaultContractValue: row.node.contractValue,
                                defaultCurrency: row.node.currency,
                              });
                              onCloseAfterNavigate?.();
                            }}
                          >
                            {t('counterparties.createRenewal')}
                          </Button>
                        ) : null}
                        {comparePair ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 text-xs"
                            onClick={() => {
                              onCompareVersions(comparePair);
                              onCloseAfterNavigate?.();
                            }}
                          >
                            {t('counterparties.compareVersions')}
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </section>

      <section
        aria-label={td('receivablesHeading', { count: String(dossier.receivables.length) })}
        data-testid="counterparty-dossier-receivables"
        className="space-y-2"
      >
        <h3 className="text-xs font-semibold text-foreground">
          {td('receivablesHeading', { count: String(dossier.receivables.length) })}
        </h3>
        {!finLoaded ? (
          <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
            {isReceivablesLoading ? td('receivablesLoadingNotice') : td('receivablesUnavailableNotice')}
          </p>
        ) : dossier.receivables.length === 0 ? (
          <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
            {td('receivablesEmpty')}
          </p>
        ) : (
          <div className="min-w-0 overflow-x-auto rounded-md border border-border">
            <Table className="min-w-[560px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{td('colKind')}</TableHead>
                  <TableHead>{td('colContract')}</TableHead>
                  <TableHead>{td('colDueDate')}</TableHead>
                  <TableHead>{td('colStatus')}</TableHead>
                  <TableHead className="text-right">{td('colAmount')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dossier.receivables.map((item) => {
                  const statusLabel =
                    item.status === 'overdue'
                      ? td('recStatusOverdue', { days: String(item.daysOverdue) })
                      : item.status === 'reported_paid'
                        ? td('recStatusReportedPaid')
                        : item.status === 'due_soon'
                          ? td('recStatusDueSoon')
                          : item.status === 'pending'
                            ? td('recStatusPending')
                            : item.status === 'paid'
                              ? td('recStatusPaid')
                              : td('recStatusWaived');

                  return (
                    <TableRow key={item.id} data-testid={`dossier-receivable-row-${item.id}`}>
                      <TableCell>
                        <Badge variant={item.kind === 'vietqr' ? 'outline' : 'secondary'} className="text-xs">
                          {item.kind === 'vietqr' ? td('kindVietQr') : td('kindInstallment')}
                        </Badge>
                      </TableCell>
                      <TableCell className="min-w-0">
                        <p className="break-words text-xs font-medium text-foreground">
                          {item.envelopeTitle}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {item.paymentCode ? `${item.label} (${item.paymentCode})` : item.label}
                        </p>
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                        {formatDossierDateDisplay(item.dueDate)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={RECEIVABLE_STATUS_VARIANT[item.status]} className="text-xs">
                          {statusLabel}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className={cn(
                          'whitespace-nowrap text-right font-mono text-xs font-medium tabular-nums text-foreground',
                        )}
                      >
                        {formatDossierMoney(item.amount, item.currency, locale)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}

export function SignCounterpartyDossierPanel({
  open,
  onOpenChange,
  dossier,
  orgLabel,
  todayYmd,
  receivablesCoverageNote,
  canCreateFollowupFor,
  onOpenEnvelope,
  onCreateFollowup,
  onCompareVersions,
}: SignCounterpartyDossierPanelProps) {
  const td = useTranslations('sign.counterpartyDossier');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={td('closeDossier')}
        className="sm:max-w-3xl"
        data-testid="sign-counterparty-dossier-dialog"
      >
        <DialogHeader>
          <DialogTitle>{td('dialogTitle', { name: dossier.displayName })}</DialogTitle>
          <DialogDescription>
            {dossier.email ? `${dossier.email} · ${td('dialogDescription')}` : td('dialogDescription')}
          </DialogDescription>
        </DialogHeader>
        <SignCounterpartyDossierContent
          dossier={dossier}
          orgLabel={orgLabel}
          todayYmd={todayYmd}
          receivablesCoverageNote={receivablesCoverageNote}
          canCreateFollowupFor={canCreateFollowupFor}
          onOpenEnvelope={onOpenEnvelope}
          onCreateFollowup={onCreateFollowup}
          onCompareVersions={onCompareVersions}
          onCloseAfterNavigate={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
