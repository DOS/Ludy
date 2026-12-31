// SPDX-License-Identifier: AGPL-3.0-only
// eSign envelopes list route (/$slug/sign/envelopes): upload PDF, filter status tabs, copy Zalo link, remind, download (#3325).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { COWORKER_ROSTER, type SignPostSealPendingItem } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { ContractVaultBar } from '../components/sign/contract-vault-bar.tsx';
import { SignFoldersBar } from '../components/sign/sign-folders-bar.tsx';
import {
  SignBatchObligationTasksDialog,
  SignObligationRowTaskButton,
} from '../components/sign/sign-obligation-task-button.tsx';
import { FolderIcon, MoreHorizontalIcon, StarIcon } from '../components/sign/sign-icons.tsx';
import {
  DocxWarningsAlert,
  inspectSelectedSignUploadFile,
  saveCreatedDocxWarnings,
  type DocxConversionStatus,
} from '../components/sign/docx-conversion-notice.tsx';
import {
  clearAllCreatedDocxWarnings,
  clearCreatedDocxWarnings,
  clearPendingDocxListNotices,
  getDocxNoticeAuthEpoch,
  listPendingDocxListNotices,
  removePendingDocxListNotice,
  sanitizeDocxWarnings,
  subscribePendingDocxListNotices,
  upsertPendingDocxListNotice,
} from '../lib/sign-docx-notices.ts';
import {
  SignCounterpartyLineagePanel,
  type CounterpartyCompareEnvelopeOption,
} from '../components/sign/sign-counterparty-lineage-panel.tsx';
import { SignConversionPulseStrip } from '../components/sign/conversion-pulse-strip.tsx';
import { SignMonthlyValueStrip } from '../components/sign/SignMonthlyValueStrip.tsx';
import { OnboardingPacketDrawer, OnboardingPacketProgressStrip } from '../components/sign/onboarding-packet-drawer.tsx';
import { SignShortcutsDialog } from '../components/sign/SignShortcutsDialog.tsx';
import {
  RenewalAddendumHost,
  RenewalQuickActions,
  buildRenewalFollowupTarget,
} from '../components/sign/renewal-quick-actions.tsx';
import { PendingObligationsBanner } from '../components/sign/pending-obligations-banner.tsx';
import {
  PostSealApprovalDrawer,
  filterPendingPostSealItems,
} from '../components/sign/post-seal-approval-drawer.tsx';
import {
  SignSignerProgressPanel,
  WaitingViewToggle,
  type WaitingSubView,
} from '../components/sign-signer-progress-panel.tsx';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { FormDialog } from '../components/form-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { OVERLAY_GUARD_SELECTOR, useListPeekNav } from '../lib/list-peek-nav.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import {
  normalizeSignEnvelopeId,
  prefetchSignEnvelope,
  scheduleIdleSignWarm,
  selectIdleWarmEnvelopeIds,
  signEnvelopeGetQueryKey,
} from '../lib/sign-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { formatIctDateTime } from '../lib/sign-business-hours.ts';
import { buildRenewalObligationTaskInput } from '../lib/sign-obligation-tasks.ts';
import {
  ARCHIVE_BULK_MAX,
  archiveLedgerCsvFilename,
  buildArchiveLedgerCsv,
  collectArchiveYears,
  filterArchiveEnvelopes,
  getCurrentVietnamYear,
  getVietnamTodayYmd,
  type ArchiveFilingFilter,
  type ArchiveOriginFilter,
  type ArchiveQuarterFilter,
} from '../lib/sign-archive-organizer.ts';
import {
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  canManageEnvelopeLinks,
  canVoidEnvelope,
  convertSignDocx,
  downloadSignFile,
  fetchUserScopeForSession,
  isSignDocxFile,
  readVerifiedSession,
  signApi,
  subscribeSignAuthStateChange,
  uploadSignPdf,
  type SignAiAnalysis,
  type SignDocxConvertCompletedResult,
  type SignDriveImportCompletedResult,
  type SignDocxToPdfWarning,
  type SignEnvelopeRecipientSummary,
  type SignEnvelopeSummary,
  type SignObligationPendingProposalItem,
  type SignObligationRenewalListItem,
  type SignObligationRenewalsSummary,
  type SignPipelinePulseBriefResult,
  type SignPulseStuckDeal,
  type SignPulseWindowDays,
  type SignRadarDepositItem,
  type SignRenewalBriefResult,
  type SignStarterTemplateKind,
} from '../lib/sign-api.ts';
import type { SignEnvelopeStatus, SignRoutingMode } from '../lib/sign-fields.ts';
import type { SignFollowupRelationshipKind } from '../lib/sign-api.ts';
import { buildInPersonSigningUrl, buildSigningUrl, copyTextToClipboard } from '../lib/sign-hash.ts';
import { buildSignZaloRemindDraft, isConfidentialSignSourceKind } from '../lib/sign-zalo-handoff.ts';
import { toast } from '../lib/toast.ts';
import { SignEmptyOnboarding } from '../components/sign/sign-empty-onboarding.tsx';
import { SignSetupWizardFields } from '../components/sign/sign-setup-wizard.tsx';
import { DataTable, Empty, ErrorText, MoneyText, PageCanvas, PageHeader, PeekSheet, TableSkeleton } from '../components/ui.tsx';
import {
  buildEnvelopePrepareStudioHref,
  canAddSetupExtraDoc,
  canAddSetupRecipient,
  createEmptyRecipientDraft,
  createSelfSignDraft,
  isRecipientDraftPopulated,
  isSetupRecipientsDirty,
  normalizeSetupRecipients,
  reorderSetupRecipient,
  shouldOpenPrepareStudio,
  stripSignFileExtension,
  validateSetupRecipient,
  type SetupAccordionSection,
  type SetupAdditionalDocument,
  type SetupCurrentUser,
  type SetupRecipientDraft,
  type SetupReminderPreset,
} from '../lib/sign-setup-wizard.ts';
import {
  SIGN_SIDEBAR_NAV_EVENT,
  computeDashboardStatusCounts,
  extractGreetingFirstName,
  formatDashboardSummaryLine,
  isEnvelopeExpiringSoon,
  isEnvelopeScheduled,
  type SignSidebarShortcutSearch,
} from '../lib/sign-dashboard-layout.ts';
import {
  computeEnvelopeQuickViewCounts,
  filterEnvelopesByQuickView,
  parseEnvelopeQuickViewParam,
  type EnvelopeQuickView,
} from '../features/sign/envelope-quick-views.ts';
import {
  EnvelopeSmartViewsBar,
  computeEnvelopeSmartViewCounts,
  filterEnvelopesBySmartView,
  parseEnvelopeSmartViewParam,
  type EnvelopeSmartView,
} from '../components/sign/envelope-smart-views.tsx';
import {
  EnvelopeMstSearchBar,
  EnvelopeMstSearchEmptyCard,
} from '../components/sign/envelope-mst-search-bar.tsx';
import {
  classifyEnvelopeSearchQuery,
  filterEnvelopesByMstSearch,
  type SearchableEnvelopeMetadata,
} from '../features/sign/envelope-mst-search.ts';
import {
  INITIAL_SIGN_NAV_CHORD_STATE,
  resolveSignNavShortcut,
  type SignNavChordState,
} from '../features/sign/sign-nav-shortcuts.ts';

const AuditDossierDialog = lazy(() =>
  import('../components/sign/audit-dossier-dialog.tsx').then((m) => ({ default: m.AuditDossierDialog })),
);
const SignTeamDigestDialog = lazy(() =>
  import('../components/sign/sign-team-digest-dialog.tsx').then((m) => ({ default: m.SignTeamDigestDialog })),
);
const SignClosedRecoveryPanel = lazy(() =>
  import('../components/sign/sign-closed-recovery-panel.tsx').then((m) => ({ default: m.SignClosedRecoveryPanel })),
);
const SignExpiringLinksPanel = lazy(() =>
  import('../components/sign/sign-expiring-links-panel.tsx').then((m) => ({ default: m.SignExpiringLinksPanel })),
);
const SignScheduledQueuePanel = lazy(() =>
  import('../components/sign/sign-scheduled-queue-panel.tsx').then((m) => ({ default: m.SignScheduledQueuePanel })),
);
const ContractDrafterDialog = lazy(() =>
  import('../components/sign/contract-drafter-dialog.tsx').then((m) => ({ default: m.ContractDrafterDialog })),
);
const FollowupEnvelopeDialog = lazy(() =>
  import('../components/sign/followup-envelope-dialog.tsx').then((m) => ({ default: m.FollowupEnvelopeDialog })),
);
const MoveToFolderDialog = lazy(() =>
  import('../components/sign/move-to-folder-dialog.tsx').then((m) => ({ default: m.MoveToFolderDialog })),
);
const PostSignArchiveOrganizerDialog = lazy(() =>
  import('../components/sign/post-sign-archive-organizer-dialog.tsx').then((m) => ({
    default: m.PostSignArchiveOrganizerDialog,
  })),
);
const SignReceivablesPanel = lazy(() =>
  import('../components/sign/sign-receivables-panel.tsx').then((m) => ({ default: m.SignReceivablesPanel })),
);
const VoidEnvelopeDialog = lazy(() =>
  import('../components/sign/void-envelope-dialog.tsx').then((m) => ({ default: m.VoidEnvelopeDialog })),
);
const VersionDiffDialog = lazy(() =>
  import('../components/sign/version-diff-dialog.tsx').then((m) => ({ default: m.VersionDiffDialog })),
);
const SignAnalyticsDrawer = lazy(() =>
  import('../components/sign/sign-analytics-drawer.tsx').then((m) => ({ default: m.SignAnalyticsDrawer })),
);
const SignFieldResponsesDrawer = lazy(() =>
  import('../components/sign/sign-field-responses-drawer.tsx').then((m) => ({ default: m.SignFieldResponsesDrawer })),
);
const ArchiveExternalDialog = lazy(() =>
  import('../components/sign/archive-external-dialog.tsx').then((m) => ({ default: m.ArchiveExternalDialog })),
);
const BulkArchiveExternalDialog = lazy(() =>
  import('../components/sign/bulk-archive-external-dialog.tsx').then((m) => ({
    default: m.BulkArchiveExternalDialog,
  })),
);
const SignCounterKioskQueueDialog = lazy(() =>
  import('../components/sign/sign-counter-kiosk-queue-dialog.tsx').then((m) => ({
    default: m.SignCounterKioskQueueDialog,
  })),
);
const PolicyAckTrackerDialog = lazy(() =>
  import('../components/sign/policy-ack-tracker.tsx').then((m) => ({
    default: m.PolicyAckTrackerDialog,
  })),
);
const MonthlyContractRegisterDrawer = lazy(() =>
  import('../components/sign/monthly-contract-register.tsx').then((m) => ({
    default: m.MonthlyContractRegisterDrawer,
  })),
);
const BatchReminderDrawer = lazy(() =>
  import('../components/sign/batch-reminder-drawer.tsx').then((m) => ({
    default: m.BatchReminderDrawer,
  })),
);

function useEverOpened(open: boolean): boolean {
  const [everOpened, setEverOpened] = useState(open);
  useEffect(() => {
    if (open) {
      setEverOpened(true);
    }
  }, [open]);
  return open || everOpened;
}

export type RadarFilterKind = 'all' | 'expiring' | 'obligations' | 'deposits';

export type DepositReminderCopyKey = 'radar.remindTemplate' | 'radar.remindTemplateWithDue';

export function buildDepositReminderCopy(
  deposit: Pick<SignRadarDepositItem, 'title' | 'amount' | 'currency' | 'memoToken' | 'dueDate'>,
  formatMoney: (amount: string, currency?: string) => string,
  formatDate: (date: string) => string,
  t: (key: DepositReminderCopyKey, values?: Record<string, string>) => string,
): string {
  const formattedAmount = formatMoney(deposit.amount, deposit.currency);
  if (deposit.dueDate) {
    return t('radar.remindTemplateWithDue', {
      title: deposit.title,
      amount: formattedAmount,
      dueDate: formatDate(deposit.dueDate),
      memo: deposit.memoToken,
    });
  }
  return t('radar.remindTemplate', {
    title: deposit.title,
    amount: formattedAmount,
    memo: deposit.memoToken,
  });
}

export type LocalRadarBriefKey =
  | 'radar.briefAllClear'
  | 'radar.briefExpiringLine'
  | 'radar.briefExpiringPlainLine'
  | 'radar.briefObligationsLine'
  | 'radar.briefObligationsPlainLine'
  | 'radar.briefDepositsLine'
  | 'radar.briefDepositsPlainLine';

export function buildLocalRadarBriefLines(params: {
  renewalItems: readonly SignObligationRenewalListItem[];
  depositItems: readonly SignRadarDepositItem[];
  summary?: SignObligationRenewalsSummary | undefined;
  formatMoney: (amount: string, currency?: string) => string;
  t: (key: LocalRadarBriefKey, values?: Record<string, string>) => string;
}): string[] {
  const { renewalItems, depositItems, summary, formatMoney, t } = params;
  const expiringCount =
    summary?.expiringCount ??
    renewalItems.filter(
      (item) =>
        item.daysUntilExpiry !== null &&
        item.daysUntilExpiry >= 0 &&
        item.daysUntilNotice !== null &&
        item.daysUntilNotice <= 30,
    ).length;
  const noticeOpenCount = renewalItems.filter(
    (item) =>
      item.daysUntilExpiry !== null &&
      item.daysUntilExpiry >= 0 &&
      item.daysUntilNotice !== null &&
      item.daysUntilNotice <= 0,
  ).length;
  const obligationCount =
    summary?.obligationCount ??
    renewalItems.reduce((acc, item) => acc + item.pendingObligationCount, 0);
  const overdueObligationCount = renewalItems.reduce((acc, item) => acc + item.overdueObligationCount, 0);
  const depositCount = summary?.depositCount ?? depositItems.length;
  const overdueDepositCount =
    summary?.overdueDepositCount ??
    depositItems.filter((d) => d.daysUntilDue !== null && d.daysUntilDue < 0 && d.signerNoticeAt === null).length;
  const totalDepositAmount = summary?.totalDepositAmount ?? '0';

  if (expiringCount === 0 && obligationCount === 0 && depositCount === 0) {
    return [t('radar.briefAllClear')];
  }

  const lines: string[] = [];
  if (expiringCount > 0) {
    lines.push(
      noticeOpenCount > 0
        ? t('radar.briefExpiringLine', { count: String(expiringCount), noticeOpen: String(noticeOpenCount) })
        : t('radar.briefExpiringPlainLine', { count: String(expiringCount) }),
    );
  }
  if (obligationCount > 0) {
    lines.push(
      overdueObligationCount > 0
        ? t('radar.briefObligationsLine', { count: String(obligationCount), overdue: String(overdueObligationCount) })
        : t('radar.briefObligationsPlainLine', { count: String(obligationCount) }),
    );
  }
  if (depositCount > 0) {
    const formattedTotal = formatMoney(totalDepositAmount, 'VND');
    lines.push(
      overdueDepositCount > 0
        ? t('radar.briefDepositsLine', {
            count: String(depositCount),
            overdue: String(overdueDepositCount),
            total: formattedTotal,
          })
        : t('radar.briefDepositsPlainLine', { count: String(depositCount), total: formattedTotal }),
    );
  }
  return lines.slice(0, 3);
}

export interface SignRenewalRadarSectionProps {
  slug?: string | undefined;
  isLoading: boolean;
  isError: boolean;
  errorText?: string | undefined;
  renewalItems: readonly SignObligationRenewalListItem[];
  depositItems: readonly SignRadarDepositItem[];
  pendingProposals?: readonly SignObligationPendingProposalItem[] | undefined;
  pendingProposalsTotalCount?: number | undefined;
  onOpenEnvelope?: ((envelopeId: string) => void) | undefined;
  summary?: SignObligationRenewalsSummary | undefined;
  radarFilter: RadarFilterKind;
  onFilterChange: (next: RadarFilterKind) => void;
  vyBrief: SignRenewalBriefResult | null;
  vyBriefPending: boolean;
  canAskVy?: boolean | undefined;
  canWriteSign?: boolean | undefined;
  onRequestVyBrief: () => void;
  selectedPeekId: string | null;
  onPeekRowClick: (id: string, event: MouseEvent<HTMLTableRowElement>) => void;
  onOpenPeek: (id: string) => void;
  canCreateFollowupFor: (item: SignEnvelopeSummary) => boolean;
  onOpenFollowup: (entry: SignObligationRenewalListItem) => void;
  onOpenAddendum?: ((entry: SignObligationRenewalListItem) => void) | undefined;
  onDownloadSealed: (item: SignEnvelopeSummary) => void;
  pendingRowAction: { id: string; kind: string } | null;
  renderEnvelopeTitleControl: (item: SignEnvelopeSummary) => ReactNode;
  onCopyDepositReminder: (deposit: SignRadarDepositItem) => void;
}

export function SignRenewalRadarSection({
  slug,
  isLoading,
  isError,
  errorText,
  renewalItems,
  depositItems,
  pendingProposals = [],
  pendingProposalsTotalCount = 0,
  onOpenEnvelope,
  summary,
  radarFilter,
  onFilterChange,
  vyBrief,
  vyBriefPending,
  canAskVy = true,
  canWriteSign = false,
  onRequestVyBrief,
  selectedPeekId,
  onPeekRowClick,
  onOpenPeek,
  canCreateFollowupFor,
  onOpenFollowup,
  onOpenAddendum,
  onDownloadSealed,
  pendingRowAction,
  renderEnvelopeTitleControl,
  onCopyDepositReminder,
}: SignRenewalRadarSectionProps) {
  const t = useTranslations('sign');
  const locale = useLocale();
  const f = useFormat();
  const activeLang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const timeZone = browserTimeZone();

  const filteredRenewals =
    radarFilter === 'deposits'
      ? []
      : radarFilter === 'expiring'
        ? renewalItems.filter((entry) => entry.obligation.expiryDate !== null)
        : radarFilter === 'obligations'
          ? renewalItems.filter((entry) => entry.pendingObligationCount > 0)
          : renewalItems;

  const filteredDeposits = radarFilter === 'all' || radarFilter === 'deposits' ? depositItems : [];
  const totalRadarRows = filteredRenewals.length + filteredDeposits.length;
  const hasAnyRadarData = renewalItems.length + depositItems.length > 0;

  const matchingVyBrief =
    vyBrief && vyBrief.lines.length > 0 && vyBrief.language === activeLang ? vyBrief : null;

  const briefLines = matchingVyBrief
    ? matchingVyBrief.lines
    : buildLocalRadarBriefLines({
        renewalItems,
        depositItems,
        summary,
        formatMoney: f.money,
        t: (key, values) => t(key as never, values as never),
      });

  const filterPills: ReadonlyArray<{ key: RadarFilterKind; label: string }> = [
    { key: 'all', label: t('radar.filterAll') },
    { key: 'expiring', label: t('radar.filterExpiring') },
    { key: 'obligations', label: t('radar.filterObligations') },
    { key: 'deposits', label: t('radar.filterDeposits') },
  ];

  return (
    <div className="space-y-3">
      <PendingObligationsBanner
        items={pendingProposals}
        totalCount={pendingProposalsTotalCount}
        canWriteSign={canWriteSign}
        onOpenEnvelope={onOpenEnvelope}
      />

      <div
        data-testid="sign-renewal-brief-card"
        className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('radar.briefTitle')}</span>
            <Badge variant={matchingVyBrief?.source === 'ai' ? 'secondary' : 'outline'}>
              {matchingVyBrief?.source === 'ai' ? t('radar.briefAiNote') : t('radar.briefDeterministicNote')}
            </Badge>
          </div>
          <ul className="space-y-0.5 text-sm text-foreground">
            {briefLines.slice(0, 3).map((line, idx) => (
              <li key={idx}>{line}</li>
            ))}
          </ul>
        </div>
        {canAskVy || (canWriteSign && slug) ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {canWriteSign && slug ? (
              <SignBatchObligationTasksDialog slug={slug} entries={renewalItems} />
            ) : null}
            {canAskVy ? (
              <AiActionButton
                aiModule="sign"
                data-testid="sign-renewal-brief-vy-btn"
                size="sm"
                variant="outline"
                className="shrink-0 max-md:min-h-11"
                loading={vyBriefPending}
                onClick={onRequestVyBrief}
              >
                {vyBriefPending ? t('radar.briefVyLoading') : t('radar.briefVyButton')}
              </AiActionButton>
            ) : null}
          </div>
        ) : null}
      </div>

      <FilterBar
        variant="embedded"
        data-testid="sign-radar-filters"
        className="rounded-lg border border-border"
        filters={
          <div className="flex flex-wrap items-center gap-1.5">
            {filterPills.map((pill) => (
              <Button
                key={pill.key}
                type="button"
                size="sm"
                variant={radarFilter === pill.key ? 'secondary' : 'ghost'}
                className="max-md:min-h-11"
                data-testid={`sign-radar-filter-${pill.key}`}
                aria-pressed={radarFilter === pill.key}
                onClick={() => onFilterChange(pill.key)}
              >
                {pill.label}
              </Button>
            ))}
          </div>
        }
        hasActiveFilters={radarFilter !== 'all'}
        onClearAll={() => onFilterChange('all')}
        clearLabel={t('filters.clearAll')}
      />

      {isLoading ? <TableSkeleton columns={5} rows={4} /> : null}
      {isError && errorText ? <ErrorText>{errorText}</ErrorText> : null}

      {!isLoading && !isError && totalRadarRows === 0 ? (
        <Empty
          title={hasAnyRadarData ? t('radar.emptyFilteredTitle') : t('obligations.renewalsEmptyTitle')}
          hint={hasAnyRadarData ? t('radar.emptyFilteredHint') : t('obligations.renewalsEmptyHint')}
        />
      ) : null}

      {totalRadarRows > 0 ? (
        <div data-testid="sign-renewals-list">
          <DataTable
            stacked
            numeric={[2]}
            head={[
              t('radar.colDocument'),
              t('radar.colType'),
              t('radar.colAmount'),
              t('radar.colDue'),
              t('radar.colAction'),
            ]}
          >
            {filteredRenewals.map((entry) => {
              const { envelope: item, obligation } = entry;
              const isSealed = item.status === 'completed' && item.sealStatus === 'sealed';
              const selected = selectedPeekId === item.id;
              const renewalBadge =
                entry.daysUntilExpiry !== null ? (
                  entry.daysUntilExpiry < 0 ? (
                    <Badge variant="outline">{t('obligations.expiredBadge')}</Badge>
                  ) : entry.daysUntilExpiry === 0 ? (
                    <Badge variant="destructive">{t('obligations.expiresTodayBadge')}</Badge>
                  ) : entry.daysUntilNotice !== null && entry.daysUntilNotice <= 0 ? (
                    <Badge variant="warning">
                      {t('obligations.noticeWindowOpenBadge', { days: String(entry.daysUntilExpiry) })}
                    </Badge>
                  ) : entry.daysUntilNotice !== null && entry.daysUntilNotice <= 30 ? (
                    <Badge variant="secondary">
                      {t('obligations.noticeSoonBadge', { days: String(entry.daysUntilNotice) })}
                    </Badge>
                  ) : null
                ) : null;
              const dueDateDisplay =
                entry.nextObligationDueDate && (!obligation.expiryDate || entry.nextObligationDueDate < obligation.expiryDate)
                  ? f.date(entry.nextObligationDueDate)
                  : obligation.expiryDate
                    ? f.date(obligation.expiryDate)
                    : '';

              return (
                <TableRow
                  key={item.id}
                  data-peek-row={item.id}
                  data-selected={selected ? 'true' : undefined}
                  onClick={(event) => onPeekRowClick(item.id, event)}
                  className={cn(
                    'cursor-pointer',
                    selected ? 'bg-primary/5 shadow-[inset_2px_0_0_var(--primary)]' : 'hover:bg-muted/40',
                  )}
                >
                  <TableCell data-label={t('radar.colDocument')}>
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      {renderEnvelopeTitleControl(item)}
                      {entry.overdueObligationCount > 0 ? (
                        <Badge variant="destructive">
                          {t('obligations.overdueCountBadge', { count: String(entry.overdueObligationCount) })}
                        </Badge>
                      ) : null}
                      {renewalBadge}
                      {obligation.autoRenew ? (
                        <Badge variant="outline">{t('obligations.autoRenewBadge')}</Badge>
                      ) : null}
                      {entry.pendingObligationCount > 0 ? (
                        <Badge variant="secondary">
                          {t('obligations.pendingCountBadge', { count: String(entry.pendingObligationCount) })}
                        </Badge>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell data-label={t('radar.colType')} className="text-foreground">
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">
                        {entry.pendingObligationCount > 0 && !obligation.expiryDate
                          ? t('radar.typeObligation')
                          : t('radar.typeRenewal')}
                      </Badge>
                      {obligation.counterpartyName ? (
                        <span className="text-xs text-muted-foreground">{obligation.counterpartyName}</span>
                      ) : null}
                    </span>
                  </TableCell>
                  <TableCell data-label={t('radar.colAmount')} className="text-right text-foreground">
                    {obligation.contractValue !== null ? (
                      <MoneyText>{f.money(obligation.contractValue, obligation.currency)}</MoneyText>
                    ) : (
                      ''
                    )}
                  </TableCell>
                  <TableCell data-label={t('radar.colDue')} className="text-muted-foreground tabular-nums">
                    {dueDateDisplay}
                  </TableCell>
                  <TableCell data-label={t('radar.colAction')} className="text-right">
                    <div className="flex flex-wrap items-center justify-end gap-1.5 max-sm:justify-start">
                      {canWriteSign && slug && !obligation.supersededAt && !obligation.supersededByEnvelopeId ? (
                        <SignObligationRowTaskButton
                          slug={slug}
                          taskInput={buildRenewalObligationTaskInput(entry, {
                            slug,
                            timeZone,
                            locale: activeLang,
                          })}
                          testId={`sign-renewal-task-btn-${item.id}`}
                        />
                      ) : null}
                      {canCreateFollowupFor(item) ? (
                        <RenewalQuickActions
                          entry={entry}
                          onRenew={onOpenFollowup}
                          onAddendum={onOpenAddendum}
                          renewTestId="sign-renewal-followup-btn"
                        />
                      ) : null}
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-8 px-0 max-md:min-h-11 max-md:min-w-11"
                              aria-label={t('radar.moreActionsLabel', { title: item.title })}
                              onClick={(event) => event.stopPropagation()}
                            />
                          }
                        >
                          <MoreHorizontalIcon className="h-4 w-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-auto min-w-44">
                          <DropdownMenuItem
                            data-peek-trigger={item.id}
                            data-testid="sign-envelope-peek-btn"
                            onClick={() => onOpenPeek(item.id)}
                          >
                            {t('peek.inspect')}
                          </DropdownMenuItem>
                          {isSealed ? (
                            <DropdownMenuItem
                              disabled={pendingRowAction !== null}
                              onClick={() => onDownloadSealed(item)}
                            >
                              {t('actions.downloadSealed')}
                            </DropdownMenuItem>
                          ) : null}
                          {slug ? (
                            <DropdownMenuItem
                              render={
                                <Link
                                  to="/$slug/sign/envelopes/$id"
                                  params={{ slug, id: item.id }}
                                />
                              }
                            >
                              {t('actions.open')}
                            </DropdownMenuItem>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}

            {filteredDeposits.map((dep) => {
              const depositStatusBadge = dep.signerNoticeAt ? (
                <Badge variant="success">{t('radar.depositNotifiedBadge')}</Badge>
              ) : dep.daysUntilDue !== null ? (
                dep.daysUntilDue < 0 ? (
                  <Badge variant="destructive">
                    {t('radar.depositOverdueBadge', { days: String(-dep.daysUntilDue) })}
                  </Badge>
                ) : dep.daysUntilDue === 0 ? (
                  <Badge variant="warning">{t('radar.depositDueTodayBadge')}</Badge>
                ) : (
                  <Badge variant="secondary">
                    {t('radar.depositDueInBadge', { days: String(dep.daysUntilDue) })}
                  </Badge>
                )
              ) : null;

              return (
                <TableRow
                  key={`deposit-${dep.envelopeId}`}
                  data-testid={`sign-radar-deposit-row-${dep.envelopeId}`}
                  className="hover:bg-muted/40"
                >
                  <TableCell data-label={t('radar.colDocument')}>
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      {slug ? (
                        <Link
                          to="/$slug/sign/envelopes/$id"
                          params={{ slug, id: dep.envelopeId }}
                          className="inline-flex items-center font-medium text-foreground hover:underline max-md:min-h-11"
                        >
                          {dep.title}
                        </Link>
                      ) : (
                        <span className="font-medium text-foreground">{dep.title}</span>
                      )}
                      {depositStatusBadge}
                    </span>
                  </TableCell>
                  <TableCell data-label={t('radar.colType')} className="text-foreground">
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{t('radar.depositBadge')}</Badge>
                      <span className="font-mono text-xs text-muted-foreground">{dep.memoToken}</span>
                    </span>
                  </TableCell>
                  <TableCell data-label={t('radar.colAmount')} className="text-right text-foreground">
                    <MoneyText>{f.money(dep.amount, dep.currency)}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('radar.colDue')} className="text-muted-foreground tabular-nums">
                    {dep.dueDate ? f.date(dep.dueDate) : ''}
                  </TableCell>
                  <TableCell data-label={t('radar.colAction')} className="text-right">
                    <div className="flex flex-wrap items-center justify-end gap-1.5 max-sm:justify-start">
                      {dep.signerNoticeAt && slug ? (
                        <Link
                          to="/$slug/bank"
                          params={{ slug }}
                          className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'max-md:min-h-11')}
                          data-testid={`sign-deposit-reconcile-btn-${dep.envelopeId}`}
                        >
                          {t('radar.openReconcileButton')}
                        </Link>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="max-md:min-h-11"
                          data-testid={`sign-deposit-remind-btn-${dep.envelopeId}`}
                          onClick={() => onCopyDepositReminder(dep)}
                        >
                          {t('radar.remindDepositButton')}
                        </Button>
                      )}
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="size-8 px-0 max-md:min-h-11 max-md:min-w-11"
                              aria-label={t('radar.moreActionsLabel', { title: dep.title })}
                            />
                          }
                        >
                          <MoreHorizontalIcon className="h-4 w-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-auto min-w-44">
                          <DropdownMenuItem onClick={() => onCopyDepositReminder(dep)}>
                            {t('radar.remindDepositButton')}
                          </DropdownMenuItem>
                          {slug ? (
                            <DropdownMenuItem
                              render={<Link to="/$slug/bank" params={{ slug }} />}
                            >
                              {t('radar.openReconcileButton')}
                            </DropdownMenuItem>
                          ) : null}
                          {slug ? (
                            <DropdownMenuItem
                              render={
                                <Link
                                  to="/$slug/sign/envelopes/$id"
                                  params={{ slug, id: dep.envelopeId }}
                                />
                              }
                            >
                              {t('actions.open')}
                            </DropdownMenuItem>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </DataTable>
        </div>
      ) : null}
    </div>
  );
}

export type EnvelopeFilterTab =
  | 'all'
  | 'actionNeeded'
  | 'approvals'
  | 'waiting'
  | 'drafts'
  | 'completed'
  | 'renewals'
  | 'counterparties'
  | 'receivables'
  | 'closed';

const ENVELOPE_BADGE_VARIANT = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
} as const;

const TAB_STATUS_FILTERS: Record<EnvelopeFilterTab, readonly SignEnvelopeStatus[] | null> = {
  all: null,
  actionNeeded: ['draft', 'sent', 'in_progress'],
  approvals: ['draft'],
  waiting: ['sent', 'in_progress'],
  drafts: ['draft'],
  completed: ['completed'],
  renewals: ['completed'],
  counterparties: null,
  receivables: null,
  closed: ['declined', 'voided', 'expired'],
};

export interface EnvelopeListFilterOptions {
  folderId?: string | null | undefined;
  starredOnly?: boolean | undefined;
  stuckViewed48h?: boolean | undefined;
}

export async function fetchEnvelopesForTab(
  tab: EnvelopeFilterTab,
  filters?: EnvelopeListFilterOptions,
): Promise<{ items: SignEnvelopeSummary[] }> {
  const extra: { folderId?: string; starredOnly?: boolean; stuckViewed48h?: boolean } = {
    ...(filters?.folderId ? { folderId: filters.folderId } : {}),
    ...(filters?.starredOnly ? { starredOnly: true } : {}),
    ...(filters?.stuckViewed48h ? { stuckViewed48h: true } : {}),
  };
  if (extra.stuckViewed48h) {
    return signApi.listEnvelopes({ ...extra, limit: 100 });
  }
  const statuses = TAB_STATUS_FILTERS[tab];
  if (!statuses) {
    return signApi.listEnvelopes({ ...extra, limit: 100 });
  }
  const responses = await Promise.all(statuses.map((status) => signApi.listEnvelopes({ ...extra, status, limit: 100 })));
  const byId = new Map<string, SignEnvelopeSummary>();
  for (const res of responses) {
    for (const item of res.items) {
      byId.set(item.id, item);
    }
  }
  const merged = [...byId.values()];
  merged.sort((a, b) =>
    a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0,
  );
  return { items: merged };
}

const VALID_TABS: ReadonlySet<string> = new Set([
  'all',
  'actionNeeded',
  'approvals',
  'waiting',
  'drafts',
  'completed',
  'renewals',
  'counterparties',
  'receivables',
  'closed',
]);

export function readInitialWorkspaceFilters(): {
  tab: EnvelopeFilterTab;
  folderId: string | null;
  starredOnly: boolean;
  stuckOnly: boolean;
  scheduledOnly: boolean;
  expiringSoonOnly: boolean;
  waitingView: WaitingSubView;
  quickView: EnvelopeQuickView;
  smartView: EnvelopeSmartView;
  createRequested: boolean;
} {
  if (typeof window === 'undefined' || !window.location) {
    return {
      tab: 'all',
      folderId: null,
      starredOnly: false,
      stuckOnly: false,
      scheduledOnly: false,
      expiringSoonOnly: false,
      waitingView: 'envelopes',
      quickView: 'all',
      smartView: 'all',
      createRequested: false,
    };
  }
  const params = new URLSearchParams(window.location.search ?? '');
  const rawTab = params.get('tab');
  const tab: EnvelopeFilterTab = rawTab && VALID_TABS.has(rawTab) ? (rawTab as EnvelopeFilterTab) : 'all';
  const rawFolder = params.get('folder')?.trim() ?? '';
  const folderId = rawFolder.length > 0 ? rawFolder : null;
  const starredOnly = params.get('starred') === '1' || params.get('starred') === 'true';
  const stuckOnly = params.get('stuck48h') === '1' || params.get('stuck48h') === 'true';
  const scheduledOnly = params.get('scheduled') === '1' || params.get('scheduled') === 'true';
  const expiringSoonOnly = params.get('expiringSoon') === '1' || params.get('expiringSoon') === 'true';
  const rawView = params.get('view');
  const waitingView: WaitingSubView = rawView === 'signers' ? 'signers' : 'envelopes';
  const quickView: EnvelopeQuickView = parseEnvelopeQuickViewParam(rawView);
  const smartView: EnvelopeSmartView = parseEnvelopeSmartViewParam(params.get('smartView'));
  const createRequested = params.get('create') === '1' || params.get('create') === 'true';
  return {
    tab,
    folderId,
    starredOnly,
    stuckOnly,
    scheduledOnly,
    expiringSoonOnly,
    waitingView,
    quickView,
    smartView,
    createRequested,
  };
}

export function syncWorkspaceFiltersToUrl(filters: {
  tab: EnvelopeFilterTab;
  folderId: string | null;
  starredOnly: boolean;
  stuckOnly: boolean;
  scheduledOnly?: boolean | undefined;
  expiringSoonOnly?: boolean | undefined;
  waitingView?: WaitingSubView | undefined;
  quickView?: EnvelopeQuickView | undefined;
  smartView?: EnvelopeSmartView | undefined;
}): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  const url = new URL(window.location.href);
  if (filters.tab !== 'all') url.searchParams.set('tab', filters.tab);
  else url.searchParams.delete('tab');
  if (filters.tab === 'actionNeeded' && filters.scheduledOnly) {
    url.searchParams.set('scheduled', '1');
  } else {
    url.searchParams.delete('scheduled');
  }
  if (filters.tab === 'actionNeeded' && filters.expiringSoonOnly) {
    url.searchParams.set('expiringSoon', '1');
  } else {
    url.searchParams.delete('expiringSoon');
  }
  if (filters.folderId) url.searchParams.set('folder', filters.folderId);
  else url.searchParams.delete('folder');
  if (filters.starredOnly) url.searchParams.set('starred', '1');
  else url.searchParams.delete('starred');
  if (filters.stuckOnly) url.searchParams.set('stuck48h', '1');
  else url.searchParams.delete('stuck48h');
  const isAnalyticalTab =
    filters.tab === 'renewals' || filters.tab === 'counterparties' || filters.tab === 'receivables';
  const isSignersSubView = filters.tab === 'waiting' && filters.waitingView === 'signers';
  if (isSignersSubView) {
    url.searchParams.set('view', 'signers');
  } else if (!isAnalyticalTab && filters.quickView && filters.quickView !== 'all') {
    url.searchParams.set('view', filters.quickView);
  } else {
    url.searchParams.delete('view');
  }
  if (!isAnalyticalTab && !isSignersSubView && filters.smartView && filters.smartView !== 'all') {
    url.searchParams.set('smartView', filters.smartView);
  } else {
    url.searchParams.delete('smartView');
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    window.history.replaceState(window.history.state, '', next);
  }
}

export function recipientAvatarToneClass(status: SignEnvelopeRecipientSummary['status']): string {
  if (status === 'signed') return 'bg-success/15 text-success';
  if (status === 'viewed') return 'bg-primary/15 text-primary ring-1 ring-primary/40';
  if (status === 'declined' || status === 'voided' || status === 'expired') {
    return 'bg-destructive/15 text-destructive';
  }
  return 'bg-muted text-foreground';
}

export function formatRecipientAvatarTitle(
  recipient: Pick<SignEnvelopeRecipientSummary, 'displayName' | 'viewedAt'>,
  formatViewedTooltip?: (viewedAt: string) => string,
): string {
  if (recipient.viewedAt && formatViewedTooltip) {
    return `${recipient.displayName} · ${formatViewedTooltip(recipient.viewedAt)}`;
  }
  return recipient.displayName;
}

function renderRecipientInitialsCell(
  item: Pick<SignEnvelopeSummary, 'recipients' | 'signerSummary'>,
  formatViewedTooltip?: (viewedAt: string) => string,
) {
  const recipients = item.recipients ?? [];
  if (recipients.length === 0 && item.signerSummary.total === 0) {
    return <span className="text-xs text-muted-foreground">-</span>;
  }
  const visible = recipients.slice(0, 3);
  const overflow = Math.max(0, recipients.length - visible.length);
  const fullLabel = recipients.map((r) => formatRecipientAvatarTitle(r, formatViewedTooltip)).join(', ');
  return (
    <div
      className="flex items-center gap-2"
      aria-label={fullLabel || undefined}
    >
      {visible.length > 0 ? (
        <div className="flex items-center -space-x-1.5" data-testid="sign-recipient-avatars">
          {visible.map((r, idx) => (
            <span
              key={`${r.displayName}-${idx}`}
              role="img"
              aria-label={formatRecipientAvatarTitle(r, formatViewedTooltip)}
              data-status={r.status}
              className={cn(
                'relative inline-flex size-7 items-center justify-center rounded-full border-2 border-card text-xs font-medium',
                recipientAvatarToneClass(r.status),
              )}
            >
              {r.initials}
              {r.status === 'viewed' ? (
                <span
                  className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-primary ring-1 ring-card"
                  aria-hidden="true"
                  data-testid="sign-recipient-viewed-dot"
                />
              ) : null}
            </span>
          ))}
          {overflow > 0 ? (
            <span className="inline-flex size-7 items-center justify-center rounded-full border-2 border-card bg-muted text-xs font-medium text-muted-foreground tabular-nums">
              +{overflow}
            </span>
          ) : null}
        </div>
      ) : null}
      {item.signerSummary.total > 0 ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          {item.signerSummary.signed}/{item.signerSummary.total}
        </span>
      ) : null}
    </div>
  );
}

export function filterEnvelopesByTab(items: readonly SignEnvelopeSummary[], tab: EnvelopeFilterTab): SignEnvelopeSummary[] {
  switch (tab) {
    case 'all':
      return [...items];
    case 'actionNeeded':
      return items.filter(
        (item) =>
          item.status === 'draft' || item.signerSummary.waitingForMe || Boolean(item.waitingForMyApproval),
      );
    case 'approvals':
      return items.filter(
        (item) =>
          item.status === 'draft' &&
          (Boolean(item.waitingForMyApproval) ||
            (item.approvalStatus !== undefined && item.approvalStatus !== 'none')),
      );
    case 'waiting':
      return items.filter((item) => item.status === 'sent' || item.status === 'in_progress');
    case 'drafts':
      return items.filter((item) => item.status === 'draft');
    case 'completed':
    case 'renewals':
      return items.filter((item) => item.status === 'completed');
    case 'counterparties':
    case 'receivables':
      return [...items];
    case 'closed':
      return items.filter((item) => item.status === 'voided' || item.status === 'declined' || item.status === 'expired');
  }
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface CreatedDocxListNotice {
  envelopeId: string;
  slug: string;
  orgId: string | null;
  userId: string | null;
  sessionId?: string | null | undefined;
  envelopeTitle?: string | undefined;
  warnings: readonly SignDocxToPdfWarning[];
}

export interface CreatedEnvelopeSubmitContext {
  slug: string;
  orgId: string | null;
  userId: string | null;
  sessionId: string | null;
  authEpoch?: number | undefined;
  sessionChanged?: boolean | undefined;
  sessionUnverified?: boolean | undefined;
  reqId: number;
}

export type PendingDocxNoticeAction =
  | { kind: 'upsert'; notice: CreatedDocxListNotice }
  | { kind: 'remove'; envelopeId: string }
  | { kind: 'clear_scope'; envelopeId: string; sessionId?: string | null | undefined; userId?: string | null | undefined }
  | { kind: 'clear_all' };

export function applyPendingDocxNoticeUpdate(
  prev: readonly CreatedDocxListNotice[],
  action: PendingDocxNoticeAction,
): CreatedDocxListNotice[] {
  switch (action.kind) {
    case 'clear_all':
      return [];
    case 'clear_scope':
      return prev.filter((item) => {
        if (item.envelopeId === action.envelopeId) return false;
        if (action.sessionId) return item.sessionId !== action.sessionId;
        if (action.userId) return Boolean(item.sessionId) || item.userId !== action.userId;
        return true;
      });
    case 'remove':
      return prev.filter((item) => item.envelopeId !== action.envelopeId);
    case 'upsert':
      return [action.notice, ...prev.filter((item) => item.envelopeId !== action.notice.envelopeId)].slice(0, 20);
  }
}

export async function reconcilePendingDocxNoticesWithSession(deps: {
  pendingNotices: readonly CreatedDocxListNotice[];
  currentUserId: string | null;
  readVerifiedSessionId: () => Promise<string | null>;
  isStillCurrent?: (() => boolean) | undefined;
  onMismatchSessionId: (liveSessionId: string) => void;
  onStaleUserCache: () => void;
}): Promise<{ verifiedSessionId: string | null; liveSessionId: string | null }> {
  const noticeSessions = new Set(
    deps.pendingNotices.filter((n) => n.sessionId).map((n) => n.sessionId as string),
  );
  if (noticeSessions.size === 0) {
    return { verifiedSessionId: null, liveSessionId: null };
  }
  const liveSessionId = await deps.readVerifiedSessionId();
  if (!liveSessionId || (deps.isStillCurrent && !deps.isStillCurrent())) {
    return { verifiedSessionId: null, liveSessionId: null };
  }
  deps.onMismatchSessionId(liveSessionId);
  const staleUserCache = deps.pendingNotices.some(
    (n) => n.sessionId === liveSessionId && n.userId && deps.currentUserId !== null && n.userId !== deps.currentUserId,
  );
  if (staleUserCache && (!deps.isStillCurrent || deps.isStillCurrent())) {
    deps.onStaleUserCache();
  }
  return {
    verifiedSessionId: noticeSessions.has(liveSessionId) ? liveSessionId : null,
    liveSessionId,
  };
}

export function isCreatedDocxListNoticeVisible(
  notice: CreatedDocxListNotice | null,
  slug: string,
  currentUserId: string | null,
  verifiedSessionId: string | null,
): boolean {
  if (!notice || notice.slug !== slug) return false;
  if (notice.sessionId && verifiedSessionId !== notice.sessionId) return false;
  if (notice.userId) return notice.userId === currentUserId;
  return Boolean(notice.sessionId && verifiedSessionId === notice.sessionId);
}

export async function captureEnvelopeSubmitContext(deps: {
  slug: string;
  reqId: number;
  includeUserScope?: boolean | undefined;
  readSessionId: () => Promise<string | null>;
  resolveScope: (
    targetSlug: string,
    expectedSessionId?: string | null,
  ) => Promise<{ orgId: string | null; userId: string | null; sessionId: string | null } | null>;
}): Promise<CreatedEnvelopeSubmitContext> {
  const authEpoch = getDocxNoticeAuthEpoch();
  let sessionId: string | null;
  try {
    sessionId = await deps.readSessionId();
  } catch {
    return {
      slug: deps.slug,
      orgId: null,
      userId: null,
      sessionId: null,
      authEpoch,
      sessionUnverified: true,
      reqId: deps.reqId,
    };
  }
  let liveScope: { orgId: string | null; userId: string | null; sessionId: string | null } | null = null;
  if (deps.includeUserScope !== false) {
    try {
      liveScope = await deps.resolveScope(deps.slug, sessionId);
    } catch {
      liveScope = null;
    }
  }
  let sessionAfter: string | null;
  try {
    sessionAfter = await deps.readSessionId();
  } catch {
    return {
      slug: deps.slug,
      orgId: null,
      userId: null,
      sessionId,
      authEpoch,
      sessionUnverified: true,
      reqId: deps.reqId,
    };
  }
  if (
    getDocxNoticeAuthEpoch() !== authEpoch ||
    sessionAfter !== sessionId ||
    (liveScope?.sessionId != null && liveScope.sessionId !== sessionId)
  ) {
    return {
      slug: deps.slug,
      orgId: null,
      userId: null,
      sessionId,
      authEpoch,
      sessionChanged: true,
      reqId: deps.reqId,
    };
  }
  return {
    slug: deps.slug,
    orgId: liveScope?.orgId ?? null,
    userId: liveScope?.userId ?? null,
    sessionId: liveScope?.sessionId ?? sessionId,
    authEpoch,
    reqId: deps.reqId,
  };
}

type ResolvedScopeDecision =
  | { kind: 'ok'; orgId: string | null; userId: string | null }
  | { kind: 'mismatch' }
  | { kind: 'unverified' };

function mergeFetchedUserScope(input: {
  expectedUserId: string | null;
  currentOrgId: string | null;
  fetched: { orgId?: string | null | undefined; userId?: string | null | undefined } | null;
}): ResolvedScopeDecision {
  if (!input.fetched) {
    return { kind: 'unverified' };
  }
  const fetchedUserId = input.fetched.userId ?? null;
  if (input.expectedUserId) {
    if (fetchedUserId && fetchedUserId !== input.expectedUserId) {
      return { kind: 'mismatch' };
    }
    if (!fetchedUserId) {
      return input.currentOrgId
        ? { kind: 'ok', orgId: input.currentOrgId, userId: input.expectedUserId }
        : { kind: 'unverified' };
    }
  }
  return {
    kind: 'ok',
    orgId: input.currentOrgId ?? input.fetched.orgId ?? null,
    userId: input.expectedUserId ?? fetchedUserId,
  };
}

type LiveSessionState = 'match' | 'unverified' | 'mismatch' | 'aborted';

async function checkLiveSessionState(deps: {
  expectedSessionId?: string | null | undefined;
  noticeHasUserId: boolean;
  resolveCurrentSessionId?: (() => Promise<string | null>) | undefined;
  isCurrentContext?: (() => boolean) | undefined;
}): Promise<LiveSessionState> {
  if (!deps.expectedSessionId) {
    return 'match';
  }
  if (!deps.resolveCurrentSessionId) {
    return deps.noticeHasUserId ? 'match' : 'unverified';
  }
  let liveSessionId: string | null;
  try {
    liveSessionId = await deps.resolveCurrentSessionId();
  } catch {
    return 'unverified';
  }
  if (deps.isCurrentContext && !deps.isCurrentContext()) {
    return 'aborted';
  }
  if (!liveSessionId) {
    return 'unverified';
  }
  if (liveSessionId !== deps.expectedSessionId) {
    return 'mismatch';
  }
  return 'match';
}

export async function handleEnvelopeCreatedWithWarnings(deps: {
  envelopeId: string;
  envelopeTitle?: string | undefined;
  warnings: readonly SignDocxToPdfWarning[];
  slug: string;
  orgId?: string | null | undefined;
  userId?: string | null | undefined;
  sessionId?: string | null | undefined;
  authEpoch?: number | undefined;
  resolveCurrentSessionId?: (() => Promise<string | null>) | undefined;
  resolveUserScope?: (() => Promise<{ orgId?: string | null | undefined; userId?: string | null | undefined; sessionId?: string | null | undefined } | null>) | undefined;
  isCurrentContext?: (() => boolean) | undefined;
  hasOtherPendingNotice?: (() => boolean) | undefined;
  onPendingNoticeAction?: ((action: PendingDocxNoticeAction) => void) | undefined;
  setCreateOpen: (open: boolean) => void;
  setCreatedDocxNotice: (notice: CreatedDocxListNotice | null) => void;
  invalidateEnvelopes: () => Promise<unknown>;
  navigateToEnvelope: (slug: string, envelopeId: string) => Promise<unknown>;
}): Promise<void> {
  const hasSignedOutSinceSubmit = (): boolean =>
    deps.authEpoch !== undefined && getDocxNoticeAuthEpoch() !== deps.authEpoch;
  const isStillCurrent = (): boolean =>
    !hasSignedOutSinceSubmit() && (!deps.isCurrentContext || deps.isCurrentContext());
  if (isStillCurrent()) {
    deps.setCreateOpen(false);
  }
  const cleanWarnings = sanitizeDocxWarnings(deps.warnings);
  let resolvedOrgId = deps.orgId ?? null;
  let resolvedUserId = deps.userId ?? null;
  // Identity proof comes strictly from the submit-time actor or session, never a post-fetch lookup alone.
  const submitSessionId = deps.sessionId ?? null;
  const hasSubmitActorProof = Boolean(deps.userId || submitSessionId);

  const buildNotice = (): CreatedDocxListNotice => ({
    envelopeId: deps.envelopeId,
    slug: deps.slug,
    orgId: resolvedOrgId,
    userId: resolvedUserId,
    sessionId: submitSessionId,
    ...(deps.envelopeTitle ? { envelopeTitle: deps.envelopeTitle } : {}),
    warnings: cleanWarnings,
  });

  const applyPendingStore = (action: PendingDocxNoticeAction): void => {
    switch (action.kind) {
      case 'upsert':
        upsertPendingDocxListNotice(action.notice);
        break;
      case 'remove':
        removePendingDocxListNotice(action.envelopeId);
        break;
      case 'clear_scope':
        clearPendingDocxListNotices({
          envelopeId: action.envelopeId,
          ...(action.sessionId ? { sessionId: action.sessionId } : {}),
          ...(action.userId ? { userId: action.userId } : {}),
        });
        break;
      case 'clear_all':
        clearPendingDocxListNotices();
        break;
    }
  };

  const clearOnMismatch = async (): Promise<void> => {
    const scopeAction: PendingDocxNoticeAction = {
      kind: 'clear_scope',
      envelopeId: deps.envelopeId,
      ...(submitSessionId ? { sessionId: submitSessionId } : deps.userId ? { userId: deps.userId } : {}),
    };
    applyPendingStore(scopeAction);
    await deps.invalidateEnvelopes();
    if (isStillCurrent()) {
      deps.onPendingNoticeAction?.(scopeAction);
      deps.setCreatedDocxNotice(null);
    }
  };

  const hasOtherPending = (): boolean =>
    Boolean(deps.hasOtherPendingNotice?.()) ||
    Boolean(deps.slug && listPendingDocxListNotices(deps.slug, null).some((n) => n.envelopeId !== deps.envelopeId));

  const showPendingOrNavigateClean = async (): Promise<void> => {
    const pendingNotice = cleanWarnings.length > 0 ? buildNotice() : null;
    if (pendingNotice) {
      applyPendingStore({ kind: 'upsert', notice: pendingNotice });
    } else {
      applyPendingStore({ kind: 'remove', envelopeId: deps.envelopeId });
    }
    await deps.invalidateEnvelopes();
    if (!isStillCurrent()) {
      return;
    }
    if (pendingNotice) {
      deps.onPendingNoticeAction?.({ kind: 'upsert', notice: pendingNotice });
      deps.setCreatedDocxNotice(pendingNotice);
      return;
    }
    deps.onPendingNoticeAction?.({ kind: 'remove', envelopeId: deps.envelopeId });
    deps.setCreatedDocxNotice(null);
    if (deps.slug && !hasOtherPending()) {
      await deps.navigateToEnvelope(deps.slug, deps.envelopeId);
    }
  };

  if (hasSignedOutSinceSubmit()) {
    await clearOnMismatch();
    return;
  }

  const initialSessionState = await checkLiveSessionState({
    expectedSessionId: submitSessionId,
    noticeHasUserId: Boolean(deps.userId),
    resolveCurrentSessionId: deps.resolveCurrentSessionId,
  });
  if (hasSignedOutSinceSubmit() || initialSessionState === 'mismatch') {
    await clearOnMismatch();
    return;
  }
  if (initialSessionState === 'unverified') {
    await showPendingOrNavigateClean();
    return;
  }

  let scopeResolutionUnverified = false;
  if (
    hasSubmitActorProof &&
    cleanWarnings.length > 0 &&
    (!resolvedUserId || !resolvedOrgId) &&
    deps.resolveUserScope
  ) {
    try {
      const fetched = await deps.resolveUserScope();
      const decision = mergeFetchedUserScope({
        expectedUserId: deps.userId ?? resolvedUserId,
        currentOrgId: resolvedOrgId,
        fetched,
      });
      if (hasSignedOutSinceSubmit() || decision.kind === 'mismatch') {
        await clearOnMismatch();
        return;
      }
      if (decision.kind === 'unverified') {
        scopeResolutionUnverified = true;
      } else {
        resolvedOrgId = decision.orgId;
        resolvedUserId = decision.userId;
      }
    } catch {
      // Non-fatal: keep banner in pending store until orgId + userId resolve cleanly.
      scopeResolutionUnverified = true;
    }
  }

  if (hasSignedOutSinceSubmit() || (deps.userId && resolvedUserId && deps.userId !== resolvedUserId)) {
    await clearOnMismatch();
    return;
  }

  const finalSessionState = await checkLiveSessionState({
    expectedSessionId: submitSessionId,
    noticeHasUserId: Boolean(deps.userId),
    resolveCurrentSessionId: deps.resolveCurrentSessionId,
  });
  if (hasSignedOutSinceSubmit() || finalSessionState === 'mismatch') {
    await clearOnMismatch();
    return;
  }
  if (finalSessionState === 'unverified' || scopeResolutionUnverified) {
    await showPendingOrNavigateClean();
    return;
  }

  let persisted = false;
  if (hasSubmitActorProof) {
    const scope = { org: resolvedOrgId, userId: resolvedUserId };
    if (cleanWarnings.length > 0) {
      persisted = saveCreatedDocxWarnings(deps.envelopeId, cleanWarnings, scope);
    } else if (resolvedOrgId && resolvedUserId) {
      clearCreatedDocxWarnings(deps.envelopeId, scope);
      persisted = true;
    }
  }

  const willAutoNavigate =
    Boolean(deps.slug) &&
    (cleanWarnings.length === 0 || persisted) &&
    !hasOtherPending();
  const listNotice = cleanWarnings.length > 0 && (!persisted || !willAutoNavigate) ? buildNotice() : null;
  if (listNotice) {
    applyPendingStore({ kind: 'upsert', notice: listNotice });
  } else {
    applyPendingStore({ kind: 'remove', envelopeId: deps.envelopeId });
  }

  await deps.invalidateEnvelopes();
  if (!isStillCurrent()) {
    return;
  }
  if (listNotice) {
    deps.onPendingNoticeAction?.({ kind: 'upsert', notice: listNotice });
    deps.setCreatedDocxNotice(listNotice);
    return;
  }
  deps.onPendingNoticeAction?.({ kind: 'remove', envelopeId: deps.envelopeId });
  deps.setCreatedDocxNotice(cleanWarnings.length > 0 ? buildNotice() : null);
  if (willAutoNavigate) {
    await deps.navigateToEnvelope(deps.slug, deps.envelopeId);
  }
}

async function verifyLiveSessionMatch(deps: {
  expectedSessionId?: string | null | undefined;
  noticeHasUserId: boolean;
  resolveCurrentSessionId?: (() => Promise<string | null>) | undefined;
  isCurrentContext?: (() => boolean) | undefined;
  onSessionMismatch: () => void;
}): Promise<boolean> {
  const state = await checkLiveSessionState(deps);
  if (state === 'mismatch') {
    deps.onSessionMismatch();
    return false;
  }
  return state === 'match';
}

export async function openCreatedDocxNoticeEnvelope(deps: {
  notice: CreatedDocxListNotice;
  currentUserId?: string | null | undefined;
  resolveCurrentSessionId?: (() => Promise<string | null>) | undefined;
  resolveUserScope?: (() => Promise<{ orgId?: string | null | undefined; userId?: string | null | undefined; sessionId?: string | null | undefined } | null>) | undefined;
  isCurrentContext?: (() => boolean) | undefined;
  setCreatedDocxNotice: (notice: CreatedDocxListNotice | null) => void;
  navigateToEnvelope: (slug: string, envelopeId: string) => Promise<unknown>;
}): Promise<boolean> {
  if (deps.isCurrentContext && !deps.isCurrentContext()) {
    return false;
  }
  // Never attribute an anonymous notice (missing both creator userId and sessionId) to the active user.
  if (!deps.notice.userId && !deps.notice.sessionId) {
    deps.setCreatedDocxNotice(null);
    return false;
  }
  const initialSessionOk = await verifyLiveSessionMatch({
    expectedSessionId: deps.notice.sessionId,
    noticeHasUserId: Boolean(deps.notice.userId),
    resolveCurrentSessionId: deps.resolveCurrentSessionId,
    isCurrentContext: deps.isCurrentContext,
    onSessionMismatch: () => deps.setCreatedDocxNotice(null),
  });
  if (!initialSessionOk) {
    return false;
  }
  const cleanWarnings = sanitizeDocxWarnings(deps.notice.warnings);
  let resolvedOrgId = deps.notice.orgId;
  // Never adopt stale cached meQuery userId when resolveUserScope can verify the live user directly.
  let resolvedUserId = deps.notice.userId ?? (!deps.resolveUserScope ? (deps.currentUserId ?? null) : null);
  const cacheDisagreesWithNotice = Boolean(
    deps.notice.userId && deps.currentUserId && deps.notice.userId !== deps.currentUserId,
  );
  if ((cleanWarnings.length > 0 && (!resolvedUserId || !resolvedOrgId)) || cacheDisagreesWithNotice) {
    if (deps.resolveUserScope) {
      try {
        const fetched = await deps.resolveUserScope();
        const decision = mergeFetchedUserScope({
          expectedUserId: deps.notice.userId ?? resolvedUserId,
          currentOrgId: resolvedOrgId,
          fetched,
        });
        if (decision.kind === 'mismatch') {
          deps.setCreatedDocxNotice(null);
          return false;
        }
        if (decision.kind === 'unverified') {
          return false;
        }
        resolvedOrgId = decision.orgId;
        resolvedUserId = decision.userId;
      } catch {
        return false;
      }
    } else if (cacheDisagreesWithNotice) {
      // Cannot confirm whether cache mismatch is stale or real without live scope lookup -> abort without clearing notice.
      return false;
    }
  }
  // Check cancellation, dismissal, and session consistency strictly BEFORE writing warnings to storage.
  if (deps.isCurrentContext && !deps.isCurrentContext()) {
    return false;
  }
  if (deps.notice.userId && resolvedUserId && deps.notice.userId !== resolvedUserId) {
    deps.setCreatedDocxNotice(null);
    return false;
  }
  const finalSessionOk = await verifyLiveSessionMatch({
    expectedSessionId: deps.notice.sessionId,
    noticeHasUserId: Boolean(deps.notice.userId),
    resolveCurrentSessionId: deps.resolveCurrentSessionId,
    isCurrentContext: deps.isCurrentContext,
    onSessionMismatch: () => deps.setCreatedDocxNotice(null),
  });
  if (!finalSessionOk) {
    return false;
  }
  if (deps.isCurrentContext && !deps.isCurrentContext()) {
    return false;
  }
  const persisted =
    cleanWarnings.length === 0 ||
    saveCreatedDocxWarnings(deps.notice.envelopeId, cleanWarnings, {
      org: resolvedOrgId,
      userId: resolvedUserId,
    });
  if (!persisted) {
    return false;
  }
  deps.setCreatedDocxNotice(null);
  await deps.navigateToEnvelope(deps.notice.slug, deps.notice.envelopeId);
  return true;
}

export type CreateEnvelopeMutationOutcome =
  | {
      cancelled: true;
    }
  | {
      cancelled: false;
      created: { envelopeId: string };
      warnings: readonly SignDocxToPdfWarning[];
      submitContext: CreatedEnvelopeSubmitContext | null;
      partialSetupWarning?: boolean | undefined;
    };

export async function submitCreateEnvelopeFromDialog(deps: {
  title: string;
  file: File | null;
  converted: SignDocxConvertCompletedResult | null;
  driveImported?: SignDriveImportCompletedResult | null | undefined;
  subject?: string | undefined;
  message?: string | undefined;
  routingMode?: SignRoutingMode | undefined;
  autoRemindBeforeExpiry?: boolean | undefined;
  additionalDocs?: readonly SetupAdditionalDocument[] | undefined;
  recipients?: readonly SetupRecipientDraft[] | undefined;
  orgSlug?: string | undefined;
  resolveSubmitContext?: (() => CreatedEnvelopeSubmitContext | Promise<CreatedEnvelopeSubmitContext>) | undefined;
  readSessionId?: (() => Promise<string | null>) | undefined;
  isMounted?: (() => boolean) | undefined;
  isSubmitContextCurrent?: ((ctx: CreatedEnvelopeSubmitContext) => boolean) | undefined;
  getLiveOrgSlug?: (() => string | null) | undefined;
  docxRequiredMessage: string;
  verifyIdentityErrorMessage?: string | undefined;
  uploadPdf: (file: File, orgSlug?: string | null, expectedSessionId?: string | null) => Promise<{ fileId: string }>;
  createEnvelope: (
    input: {
      title: string;
      subject?: string;
      message?: string;
      routingMode: SignRoutingMode;
      sourceFileId: string;
      sourceDocxSha256?: string;
      autoRemindBeforeExpiry?: boolean;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ envelopeId: string }>;
  addEnvelopeDocument?:
    | ((
        input: {
          envelopeId: string;
          sourceFileId: string;
          title?: string;
          sourceDocxSha256?: string;
        },
        orgSlug?: string | null,
        expectedSessionId?: string | null,
      ) => Promise<unknown>)
    | undefined;
  addSigner?:
    | ((
        input: {
          envelopeId: string;
          routingOrder?: number;
          signerRole: SetupRecipientDraft['signerRole'];
          name: string;
          email?: string;
          phone?: string;
          deliveryMode: SetupRecipientDraft['deliveryMode'];
          requireEmailOtp: boolean;
        },
        orgSlug?: string | null,
        expectedSessionId?: string | null,
      ) => Promise<unknown>)
    | undefined;
}): Promise<CreateEnvelopeMutationOutcome> {
  const readLiveOrg = deps.getLiveOrgSlug ?? getCurrentOrg;
  const isSessionConsistent = async (ctx: CreatedEnvelopeSubmitContext | null): Promise<'match' | 'changed' | 'unverified'> => {
    if (ctx?.sessionChanged) return 'changed';
    if (ctx?.authEpoch !== undefined && getDocxNoticeAuthEpoch() !== ctx.authEpoch) return 'changed';
    if (ctx?.sessionUnverified) return 'unverified';
    if (ctx && deps.readSessionId) {
      let liveSessionId: string | null;
      try {
        liveSessionId = await deps.readSessionId();
      } catch {
        return 'unverified';
      }
      if (ctx.authEpoch !== undefined && getDocxNoticeAuthEpoch() !== ctx.authEpoch) return 'changed';
      if (liveSessionId !== ctx.sessionId) return 'changed';
    }
    return 'match';
  };
  const isActiveFor = (ctx: CreatedEnvelopeSubmitContext | null, fallbackSlug: string | undefined): boolean => {
    if (deps.isMounted && !deps.isMounted()) return false;
    const liveOrg = typeof readLiveOrg === 'function' ? readLiveOrg() : null;
    if (ctx) {
      if (ctx.sessionChanged) return false;
      if (deps.isSubmitContextCurrent && !deps.isSubmitContextCurrent(ctx)) return false;
      if (liveOrg !== null && ctx.slug && liveOrg !== ctx.slug) return false;
      return true;
    }
    if (liveOrg !== null && fallbackSlug && liveOrg !== fallbackSlug) return false;
    return true;
  };
  const ensureReadyForWrite = async (
    ctx: CreatedEnvelopeSubmitContext | null,
    fallbackSlug: string | undefined,
  ): Promise<'match' | 'cancelled' | 'unverified'> => {
    if (!isActiveFor(ctx, fallbackSlug)) return 'cancelled';
    const sessionState = await isSessionConsistent(ctx);
    if (!isActiveFor(ctx, fallbackSlug) || sessionState === 'changed') return 'cancelled';
    return sessionState;
  };

  const submitContext = deps.resolveSubmitContext ? await deps.resolveSubmitContext() : null;
  const pinnedOrgSlug = submitContext?.slug || deps.orgSlug || undefined;
  const preWriteState = await ensureReadyForWrite(submitContext, pinnedOrgSlug);
  if (preWriteState === 'cancelled') {
    return { cancelled: true };
  }
  if (preWriteState === 'unverified') {
    throw new Error(deps.verifyIdentityErrorMessage ?? deps.docxRequiredMessage);
  }
  if (
    submitContext !== null &&
    deps.converted &&
    deps.converted.warnings.length > 0 &&
    !submitContext.userId &&
    !submitContext.sessionId
  ) {
    throw new Error(deps.verifyIdentityErrorMessage ?? deps.docxRequiredMessage);
  }
  const expectedSessionId = submitContext !== null ? submitContext.sessionId : undefined;
  const runWrite = async <T,>(fn: () => Promise<T>): Promise<{ cancelled: true } | { cancelled: false; value: T }> => {
    try {
      return { cancelled: false, value: await fn() };
    } catch (error) {
      if (error instanceof SignSessionMismatchError) {
        return { cancelled: true };
      }
      if (error instanceof SignSessionUnverifiedError) {
        if (!isActiveFor(submitContext, pinnedOrgSlug)) return { cancelled: true };
        throw new Error(deps.verifyIdentityErrorMessage ?? deps.docxRequiredMessage);
      }
      throw error;
    }
  };
  const optionalCreateFields = {
    ...(deps.subject !== undefined ? { subject: deps.subject } : {}),
    ...(deps.message !== undefined ? { message: deps.message } : {}),
    ...(deps.autoRemindBeforeExpiry !== undefined ? { autoRemindBeforeExpiry: deps.autoRemindBeforeExpiry } : {}),
  };
  const routingMode: SignRoutingMode = deps.routingMode ?? 'parallel';

  const applyPostCreateSetup = async (envelopeId: string): Promise<boolean> => {
    let hadPartialFailure = false;
    const extraDocs = deps.additionalDocs ?? [];
    if (extraDocs.length > 0 && deps.addEnvelopeDocument) {
      for (const doc of extraDocs) {
        const state = await ensureReadyForWrite(submitContext, pinnedOrgSlug);
        if (state !== 'match') {
          hadPartialFailure = true;
          break;
        }
        try {
          if (doc.kind === 'docx') {
            if (!doc.converted) {
              hadPartialFailure = true;
              continue;
            }
            const added = await runWrite(() =>
              deps.addEnvelopeDocument!(
                {
                  envelopeId,
                  sourceFileId: doc.converted!.fileId,
                  title: stripSignFileExtension(doc.file.name),
                  sourceDocxSha256: doc.converted!.sourceDocxSha256,
                },
                pinnedOrgSlug,
                expectedSessionId,
              ),
            );
            if (added.cancelled) {
              hadPartialFailure = true;
              break;
            }
          } else {
            const uploaded = await runWrite(() => deps.uploadPdf(doc.file, pinnedOrgSlug, expectedSessionId));
            if (uploaded.cancelled) {
              hadPartialFailure = true;
              break;
            }
            const postState = await ensureReadyForWrite(submitContext, pinnedOrgSlug);
            if (postState !== 'match') {
              hadPartialFailure = true;
              break;
            }
            const added = await runWrite(() =>
              deps.addEnvelopeDocument!(
                {
                  envelopeId,
                  sourceFileId: uploaded.value.fileId,
                  title: stripSignFileExtension(doc.file.name),
                },
                pinnedOrgSlug,
                expectedSessionId,
              ),
            );
            if (added.cancelled) {
              hadPartialFailure = true;
              break;
            }
          }
        } catch {
          hadPartialFailure = true;
        }
      }
    }
    const recipients = (deps.recipients ?? []).filter(isRecipientDraftPopulated);
    if (recipients.length > 0 && deps.addSigner) {
      const normalized = normalizeSetupRecipients(recipients, routingMode);
      for (const recipient of normalized) {
        const state = await ensureReadyForWrite(submitContext, pinnedOrgSlug);
        if (state !== 'match') {
          hadPartialFailure = true;
          break;
        }
        const cleanEmail = recipient.email.trim();
        const cleanPhone = recipient.phone.trim();
        try {
          const added = await runWrite(() =>
            deps.addSigner!(
              {
                envelopeId,
                routingOrder: recipient.routingOrder,
                signerRole: recipient.signerRole,
                name: recipient.name.trim(),
                ...(cleanEmail ? { email: cleanEmail } : {}),
                ...(cleanPhone ? { phone: cleanPhone } : {}),
                deliveryMode: recipient.deliveryMode,
                requireEmailOtp: recipient.requireEmailOtp,
              },
              pinnedOrgSlug,
              expectedSessionId,
            ),
          );
          if (added.cancelled) {
            hadPartialFailure = true;
            break;
          }
        } catch {
          hadPartialFailure = true;
        }
      }
    }
    return hadPartialFailure;
  };

  if (deps.driveImported) {
    const createdOutcome = await runWrite(() =>
      deps.createEnvelope(
        {
          title: deps.title,
          routingMode,
          sourceFileId: deps.driveImported!.fileId,
          ...(deps.driveImported!.sourceDocxSha256 ? { sourceDocxSha256: deps.driveImported!.sourceDocxSha256 } : {}),
          ...optionalCreateFields,
        },
        pinnedOrgSlug,
        expectedSessionId,
      ),
    );
    if (createdOutcome.cancelled) return { cancelled: true };
    const partialSetupWarning = await applyPostCreateSetup(createdOutcome.value.envelopeId);
    return {
      cancelled: false,
      created: createdOutcome.value,
      warnings: deps.driveImported.warnings,
      submitContext,
      ...(partialSetupWarning ? { partialSetupWarning: true } : {}),
    };
  }
  if (deps.converted) {
    const createdOutcome = await runWrite(() =>
      deps.createEnvelope(
        {
          title: deps.title,
          routingMode,
          sourceFileId: deps.converted!.fileId,
          sourceDocxSha256: deps.converted!.sourceDocxSha256,
          ...optionalCreateFields,
        },
        pinnedOrgSlug,
        expectedSessionId,
      ),
    );
    if (createdOutcome.cancelled) return { cancelled: true };
    const partialSetupWarning = await applyPostCreateSetup(createdOutcome.value.envelopeId);
    return {
      cancelled: false,
      created: createdOutcome.value,
      warnings: deps.converted.warnings,
      submitContext,
      ...(partialSetupWarning ? { partialSetupWarning: true } : {}),
    };
  }
  if (!deps.file || isSignDocxFile(deps.file)) {
    throw new Error(deps.docxRequiredMessage);
  }
  const primaryFile = deps.file;
  const uploadedOutcome = await runWrite(() => deps.uploadPdf(primaryFile, pinnedOrgSlug, expectedSessionId));
  if (uploadedOutcome.cancelled) {
    return { cancelled: true };
  }
  const postUploadState = await ensureReadyForWrite(submitContext, pinnedOrgSlug);
  if (postUploadState === 'cancelled') {
    return { cancelled: true };
  }
  if (postUploadState === 'unverified') {
    throw new Error(deps.verifyIdentityErrorMessage ?? deps.docxRequiredMessage);
  }
  const createdOutcome = await runWrite(() =>
    deps.createEnvelope(
      {
        title: deps.title,
        routingMode,
        sourceFileId: uploadedOutcome.value.fileId,
        ...optionalCreateFields,
      },
      pinnedOrgSlug,
      expectedSessionId,
    ),
  );
  if (createdOutcome.cancelled) return { cancelled: true };
  const partialSetupWarning = await applyPostCreateSetup(createdOutcome.value.envelopeId);
  return {
    cancelled: false,
    created: createdOutcome.value,
    warnings: [],
    submitContext,
    ...(partialSetupWarning ? { partialSetupWarning: true } : {}),
  };
}

export function CreateEnvelopeDialog({
  onClose,
  onCreated,
  orgSlug,
  initialFile = null,
  initialSelfSign = false,
  currentUser = null,
  captureContext,
  isContextValid,
}: {
  onClose: () => void;
  onCreated: (
    envelopeId: string,
    warnings?: readonly SignDocxToPdfWarning[],
    submitContext?: CreatedEnvelopeSubmitContext | null,
    envelopeTitle?: string,
    options?: { openStudio?: boolean },
  ) => Promise<void> | void;
  orgSlug?: string | undefined;
  initialFile?: File | null | undefined;
  initialSelfSign?: boolean | undefined;
  currentUser?: SetupCurrentUser | null | undefined;
  captureContext?:
    | ((options?: { needsUserScope?: boolean }) => CreatedEnvelopeSubmitContext | Promise<CreatedEnvelopeSubmitContext>)
    | undefined;
  isContextValid?: ((ctx: CreatedEnvelopeSubmitContext) => boolean) | undefined;
}) {
  const t = useTranslations('sign');
  const [title, setTitle] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectingFile, setInspectingFile] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [docxStatus, setDocxStatus] = useState<DocxConversionStatus>('idle');
  const [docxResult, setDocxResult] = useState<SignDocxConvertCompletedResult | null>(null);
  const [driveImported, setDriveImported] = useState<SignDriveImportCompletedResult | null>(null);
  const [additionalDocs, setAdditionalDocs] = useState<SetupAdditionalDocument[]>([]);
  const [openSections, setOpenSections] = useState<ReadonlySet<SetupAccordionSection>>(() =>
    initialSelfSign ? new Set<SetupAccordionSection>(['documents', 'recipients']) : new Set<SetupAccordionSection>(['documents']),
  );
  const [initialSelfDraft] = useState<SetupRecipientDraft | null>(() =>
    initialSelfSign ? createSelfSignDraft(currentUser, t('setupWizard.selfSignFallbackName')) : null,
  );
  const [selfSignMode, setSelfSignMode] = useState(Boolean(initialSelfSign));
  const [routingMode, setRoutingMode] = useState<SignRoutingMode>('parallel');
  const [recipients, setRecipients] = useState<SetupRecipientDraft[]>(() =>
    initialSelfDraft ? [initialSelfDraft] : [],
  );
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [reminderPreset, setReminderPreset] = useState<SetupReminderPreset>('smart');
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const [capturingContext, setCapturingContext] = useState(false);
  const pickTokenRef = useRef(0);
  const extraDocCounterRef = useRef(0);
  const recipientCounterRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pickTokenRef.current += 1;
    };
  }, []);

  const createMutation = useMutation({
    mutationFn: async (input: {
      title: string;
      file: File | null;
      converted: SignDocxConvertCompletedResult | null;
      driveImported: SignDriveImportCompletedResult | null;
      subject?: string | undefined;
      message?: string | undefined;
      routingMode: SignRoutingMode;
      autoRemindBeforeExpiry: boolean;
      additionalDocs: readonly SetupAdditionalDocument[];
      recipients: readonly SetupRecipientDraft[];
      openStudio: boolean;
      pinnedOrgSlug: string | undefined;
      preCapturedContext?: CreatedEnvelopeSubmitContext | null | undefined;
      isSubmitContextCurrent: ((ctx: CreatedEnvelopeSubmitContext) => boolean) | undefined;
    }) => {
      return submitCreateEnvelopeFromDialog({
        title: input.title,
        file: input.file,
        converted: input.converted,
        driveImported: input.driveImported,
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        routingMode: input.routingMode,
        autoRemindBeforeExpiry: input.autoRemindBeforeExpiry,
        additionalDocs: input.additionalDocs,
        recipients: input.recipients,
        orgSlug: input.pinnedOrgSlug,
        resolveSubmitContext:
          input.preCapturedContext !== undefined ? () => input.preCapturedContext! : undefined,
        readSessionId: async () => (await readVerifiedSession()).sessionId,
        isMounted: () => mountedRef.current,
        isSubmitContextCurrent: input.isSubmitContextCurrent,
        docxRequiredMessage: t('pdfRequired'),
        verifyIdentityErrorMessage: t('docxCreateIdentityPending'),
        uploadPdf: (file, targetSlug, expectedSessionId) => uploadSignPdf(file, targetSlug, expectedSessionId),
        createEnvelope: (payload, targetSlug, expectedSessionId) =>
          signApi.createEnvelope(payload, targetSlug, expectedSessionId),
        addEnvelopeDocument: (payload, targetSlug, expectedSessionId) =>
          signApi.addEnvelopeDocument(payload, targetSlug, expectedSessionId),
        addSigner: (payload, targetSlug, expectedSessionId) =>
          signApi.addSigner(payload, targetSlug, expectedSessionId),
      });
    },
    onSuccess: async (outcome, variables) => {
      if (outcome.cancelled) return;
      const inCurrentContext =
        mountedRef.current &&
        (!isContextValid || !outcome.submitContext || isContextValid(outcome.submitContext));
      if (inCurrentContext) {
        if (outcome.partialSetupWarning) {
          toast(t('setupWizard.partialSetupWarning'), 'error');
        } else {
          toast(outcome.warnings.length > 0 ? t('docxWarningBanner') : t('createdToast'));
        }
      }
      await onCreated(
        outcome.created.envelopeId,
        outcome.warnings,
        outcome.submitContext,
        variables.title,
        { openStudio: variables.openStudio },
      );
    },
    onError: (error) => {
      if (mountedRef.current) setFormError(errorMessage(error));
    },
  });

  const processSelectedFile = async (file: File | null) => {
    const token = ++pickTokenRef.current;
    setSelectedFile(null);
    setDriveImported(null);
    setFormError(null);
    setDocxStatus('idle');
    setDocxResult(null);
    if (!file) {
      setInspectingFile(false);
      return;
    }
    setInspectingFile(true);
    const checked = await inspectSelectedSignUploadFile(file);
    if (!mountedRef.current || pickTokenRef.current !== token) return;
    setInspectingFile(false);
    if (!checked.ok) {
      setFormError(t(checked.errorKey));
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
    setTitle((prev) => (prev.trim() ? prev : checked.fallbackTitle));
    if (checked.kind === 'docx') {
      setDocxStatus('converting');
      try {
        const converted = await convertSignDocx(file, orgSlug || undefined);
        if (!mountedRef.current || pickTokenRef.current !== token) return;
        setDocxResult(converted);
        setDocxStatus('ready');
      } catch (error) {
        if (!mountedRef.current || pickTokenRef.current !== token) return;
        setSelectedFile(null);
        setDocxStatus('error');
        setFormError(errorMessage(error));
      }
    }
  };

  const handleAddExtraDoc = async (file: File | null) => {
    if (!file || !canAddSetupExtraDoc(additionalDocs.length)) return;
    setFormError(null);
    const checked = await inspectSelectedSignUploadFile(file);
    if (!mountedRef.current) return;
    if (!checked.ok) {
      setFormError(t(checked.errorKey));
      return;
    }
    const localId = `extra-doc-${++extraDocCounterRef.current}`;
    const nextEntry: SetupAdditionalDocument = {
      localId,
      file,
      kind: checked.kind,
      status: checked.kind === 'docx' ? 'converting' : 'ready',
      converted: null,
      error: null,
    };
    setAdditionalDocs((prev) => [...prev, nextEntry]);
    setLiveAnnouncement(t('setupWizard.announcedExtraDocAdded', { name: file.name }));
    if (checked.kind === 'docx') {
      try {
        const converted = await convertSignDocx(file, orgSlug || undefined);
        if (!mountedRef.current) return;
        setAdditionalDocs((prev) =>
          prev.map((item) =>
            item.localId === localId ? { ...item, status: 'ready', converted, error: null } : item,
          ),
        );
      } catch (error) {
        if (!mountedRef.current) return;
        const msg = errorMessage(error);
        setAdditionalDocs((prev) =>
          prev.map((item) => (item.localId === localId ? { ...item, status: 'error', error: msg } : item)),
        );
      }
    }
  };

  const handleRemoveExtraDoc = (localId: string) => {
    const removed = additionalDocs.find((item) => item.localId === localId);
    setAdditionalDocs((prev) => prev.filter((item) => item.localId !== localId));
    if (removed) {
      setLiveAnnouncement(t('setupWizard.announcedExtraDocRemoved', { name: removed.file.name }));
    }
  };

  const handleToggleSection = (section: SetupAccordionSection) => {
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  };

  const handleExpandSection = (section: SetupAccordionSection) => {
    setOpenSections((prev) => {
      if (prev.has(section)) return prev;
      const next = new Set(prev);
      next.add(section);
      return next;
    });
  };

  const handleToggleSelfSign = (enabled: boolean) => {
    setSelfSignMode(enabled);
    if (enabled) {
      setRoutingMode('parallel');
      setRecipients([createSelfSignDraft(currentUser, t('setupWizard.selfSignFallbackName'))]);
      setLiveAnnouncement(t('setupWizard.announcedSelfSignOn'));
    } else {
      setRecipients([]);
      setLiveAnnouncement(t('setupWizard.announcedSelfSignOff'));
    }
  };

  const handleRoutingModeChange = (mode: SignRoutingMode) => {
    setRoutingMode(mode);
    setRecipients((prev) => normalizeSetupRecipients(prev, mode));
  };

  const handleAddRecipient = () => {
    if (!canAddSetupRecipient(recipients.length)) return;
    const localId = `setup-rec-${++recipientCounterRef.current}`;
    setRecipients((prev) => {
      if (!canAddSetupRecipient(prev.length)) return prev;
      return normalizeSetupRecipients([...prev, createEmptyRecipientDraft(prev.length + 1, localId)], routingMode);
    });
    setLiveAnnouncement(t('setupWizard.announcedRecipientAdded'));
  };

  const handleUpdateRecipient = (localId: string, patch: Partial<SetupRecipientDraft>) => {
    setRecipients((prev) => prev.map((item) => (item.localId === localId ? { ...item, ...patch } : item)));
  };

  const handleRemoveRecipient = (localId: string) => {
    setRecipients((prev) => normalizeSetupRecipients(prev.filter((item) => item.localId !== localId), routingMode));
    setLiveAnnouncement(t('setupWizard.announcedRecipientRemoved'));
  };

  const handleReorderRecipient = (localId: string, direction: 'up' | 'down') => {
    setRecipients((prev) => reorderSetupRecipient(prev, localId, direction, routingMode));
  };

  useEffect(() => {
    if (initialFile) {
      void processSelectedFile(initialFile);
    }
    // Only pre-process initialFile when passed from the quick dropzone on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFile]);

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    await processSelectedFile(file);
  };

  const anyExtraDocConverting = additionalDocs.some((doc) => doc.status === 'converting');
  const anyExtraDocError = additionalDocs.some((doc) => doc.status === 'error');

  const submitWizard = async (studioRequested: boolean) => {
    if (
      capturingContext ||
      inspectingFile ||
      createMutation.isPending ||
      docxStatus === 'converting' ||
      anyExtraDocConverting
    ) {
      return;
    }
    setFormError(null);
    if (!selectedFile && !driveImported) {
      handleExpandSection('documents');
      setFormError(t('pdfRequired'));
      return;
    }
    if (selectedFile && (docxStatus === 'error' || (isSignDocxFile(selectedFile) && !docxResult))) {
      setSelectedFile(null);
      setDocxStatus('error');
      setFormError(t('pdfRequired'));
      return;
    }
    const failedExtraDoc = additionalDocs.find((doc) => doc.status === 'error');
    if (failedExtraDoc) {
      handleExpandSection('documents');
      setFormError(failedExtraDoc.error || t('pdfRequired'));
      return;
    }
    const populatedRecipients = recipients.filter(isRecipientDraftPopulated);
    const recipientsToValidate = selfSignMode ? recipients : populatedRecipients;
    for (const recipient of recipientsToValidate) {
      const err = validateSetupRecipient(recipient);
      if (err) {
        handleExpandSection('recipients');
        const displayIdx = recipients.findIndex((item) => item.localId === recipient.localId);
        const order = String(displayIdx >= 0 ? displayIdx + 1 : 1);
        if (err === 'name_required') {
          setFormError(t('setupWizard.recipientErrorNameRequired', { order }));
        } else if (err === 'email_required') {
          setFormError(t('setupWizard.recipientErrorEmailRequired', { order }));
        } else {
          setFormError(t('setupWizard.recipientErrorInvalidEmail', { order }));
        }
        return;
      }
    }

    const fallbackName = selectedFile?.name ?? driveImported?.filename ?? 'hop-dong.pdf';
    const cleanTitle = title.trim() || stripSignFileExtension(fallbackName);
    const cleanSubject = subject.trim() || undefined;
    const cleanMessage = message.trim() || undefined;
    const openStudio = shouldOpenPrepareStudio({
      studioRequested,
      selfSignMode,
      populatedRecipientCount: populatedRecipients.length,
    });
    const needsUserScope = Boolean(docxResult && docxResult.warnings.length > 0);
    let preCapturedContext: CreatedEnvelopeSubmitContext | null | undefined;
    if (captureContext) {
      setCapturingContext(true);
      try {
        preCapturedContext = await captureContext({ needsUserScope });
      } catch {
        if (mountedRef.current) setFormError(t('docxCreateIdentityPending'));
        return;
      } finally {
        if (mountedRef.current) setCapturingContext(false);
      }
      if (!mountedRef.current || (isContextValid && !isContextValid(preCapturedContext))) {
        return;
      }
      if (preCapturedContext.sessionChanged) {
        return;
      }
      if (preCapturedContext.sessionUnverified) {
        setFormError(t('docxCreateIdentityPending'));
        return;
      }
    }
    createMutation.mutate({
      title: cleanTitle,
      file: selectedFile,
      converted: docxResult,
      driveImported,
      subject: cleanSubject,
      message: cleanMessage,
      routingMode,
      autoRemindBeforeExpiry: reminderPreset === 'smart',
      additionalDocs: additionalDocs.filter((doc) => doc.status === 'ready'),
      recipients: populatedRecipients,
      openStudio,
      pinnedOrgSlug: orgSlug || undefined,
      preCapturedContext,
      isSubmitContextCurrent: isContextValid,
    });
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await submitWizard(false);
  };

  const isDirty =
    title.trim() !== '' ||
    selectedFile !== null ||
    driveImported !== null ||
    additionalDocs.length > 0 ||
    subject.trim() !== '' ||
    message.trim() !== '' ||
    isSetupRecipientsDirty(recipients, initialSelfDraft);

  const isBusy = capturingContext || createMutation.isPending;
  const isSubmitDisabled =
    capturingContext ||
    inspectingFile ||
    docxStatus === 'converting' ||
    docxStatus === 'error' ||
    anyExtraDocConverting ||
    anyExtraDocError;

  return (
    <FormDialog
      testId="sign-create-dialog"
      title={t('createTitle')}
      description={t('createHint')}
      busy={isBusy}
      submitDisabled={isSubmitDisabled}
      dirty={isDirty}
      submitLabel={t('createSubmit')}
      submitTestId="sign-create-submit-btn"
      onClose={onClose}
      onSubmit={handleCreateSubmit}
    >
      <SignSetupWizardFields
        formError={formError}
        title={title}
        onTitleChange={setTitle}
        selectedFile={selectedFile}
        initialFile={initialFile}
        docxStatus={docxStatus}
        docxResult={docxResult}
        onPrimaryFileChange={(e) => void handleFileChange(e)}
        onPhotoPdfReady={(pdfFile) => void processSelectedFile(pdfFile)}
        driveImported={driveImported}
        onDriveImported={(imported) => {
          pickTokenRef.current += 1;
          setSelectedFile(null);
          setInspectingFile(false);
          setDocxStatus('idle');
          setDocxResult(null);
          setFormError(null);
          setDriveImported(imported);
          setTitle((prev) => (prev.trim() ? prev : stripSignFileExtension(imported.filename)));
        }}
        onDriveImportError={(message) => setFormError(message)}
        additionalDocs={additionalDocs}
        onAddExtraDoc={(file) => void handleAddExtraDoc(file)}
        onRemoveExtraDoc={handleRemoveExtraDoc}
        openSections={openSections}
        onToggleSection={handleToggleSection}
        onExpandSection={handleExpandSection}
        selfSignMode={selfSignMode}
        onToggleSelfSign={handleToggleSelfSign}
        routingMode={routingMode}
        onRoutingModeChange={handleRoutingModeChange}
        recipients={recipients}
        onAddRecipient={handleAddRecipient}
        onUpdateRecipient={handleUpdateRecipient}
        onRemoveRecipient={handleRemoveRecipient}
        onReorderRecipient={handleReorderRecipient}
        subject={subject}
        onSubjectChange={setSubject}
        message={message}
        onMessageChange={setMessage}
        reminderPreset={reminderPreset}
        onReminderPresetChange={setReminderPreset}
        busy={isBusy}
        submitDisabled={isSubmitDisabled}
        onSubmitToStudio={() => void submitWizard(true)}
        liveAnnouncement={liveAnnouncement}
      />
    </FormDialog>
  );
}

const SIGNER_ROLE_KEYS = {
  signer: 'signer.roles.signer',
  approver: 'signer.roles.approver',
  cc: 'signer.roles.cc',
} as const;

const SIGNER_STATUS_KEYS = {
  waiting: 'signer.statuses.waiting',
  pending: 'signer.statuses.pending',
  viewed: 'signer.statuses.viewed',
  signed: 'signer.statuses.signed',
  declined: 'signer.statuses.declined',
  voided: 'signer.statuses.voided',
  expired: 'signer.statuses.expired',
} as const;

type EnvelopeDetailPayload = Awaited<ReturnType<typeof signApi.getEnvelope>>;
type EnvelopeObligationPayload = Awaited<ReturnType<typeof signApi.getObligation>>;

function SignEnvelopePeekContent({
  item,
  detail,
  detailLoading,
  detailError,
  renewalEntry,
  obligationData,
  aiAnalysis,
  canStartInPerson,
  inPersonPendingSignerId,
  onStartInPerson,
}: {
  item: SignEnvelopeSummary;
  detail: EnvelopeDetailPayload | null | undefined;
  detailLoading: boolean;
  detailError: unknown;
  renewalEntry: SignObligationRenewalListItem | null;
  obligationData: EnvelopeObligationPayload | null | undefined;
  aiAnalysis: SignAiAnalysis | null | undefined;
  canStartInPerson: boolean;
  inPersonPendingSignerId: string | null;
  onStartInPerson: (signerId: string) => void;
}) {
  const t = useTranslations('sign');
  const f = useFormat();
  const signers = detail?.signers ?? [];
  const obligation = renewalEntry?.obligation ?? obligationData?.obligation ?? null;
  const pendingObligationCount =
    renewalEntry?.pendingObligationCount ??
    (obligation ? obligation.obligations.filter((entry) => entry.status === 'pending').length : 0);
  const nextObligationDueDate =
    renewalEntry?.nextObligationDueDate ??
    obligation?.obligations
      .filter((entry) => entry.status === 'pending' && Boolean(entry.dueDate))
      .map((entry) => entry.dueDate as string)
      .sort()[0] ??
    null;

  const hasAiSummary = Boolean(
    aiAnalysis &&
      (aiAnalysis.status === 'completed' ||
        aiAnalysis.summaryText ||
        aiAnalysis.riskClauses.length > 0 ||
        aiAnalysis.proposedFields.length > 0),
  );
  const isActive = item.status === 'sent' || item.status === 'in_progress';

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.metaSection')}</h3>
        <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-xs sm:grid-cols-2">
          <div>
            <dt className="text-subtle-foreground">{t('routing.label')}</dt>
            <dd className="font-medium text-foreground">{t(`routing.${item.routingMode}`)}</dd>
          </div>
          <div>
            <dt className="text-subtle-foreground">{t('columns.createdAt')}</dt>
            <dd className="tabular-nums text-muted-foreground">{f.dateTime(item.createdAt)}</dd>
          </div>
          {item.expiresAt ? (
            <div>
              <dt className="text-subtle-foreground">{t('peek.expiresAt')}</dt>
              <dd className="tabular-nums text-muted-foreground">{f.dateTime(item.expiresAt)}</dd>
            </div>
          ) : null}
          {item.certificateCode ? (
            <div>
              <dt className="text-subtle-foreground">{t('peek.certificateCode')}</dt>
              <dd className="font-mono text-foreground">{item.certificateCode}</dd>
            </div>
          ) : null}
        </dl>
      </section>

      <section className="space-y-2" data-testid="sign-peek-signers">
        <h3 className="text-xs font-semibold text-muted-foreground">
          {t('peek.signersSection', { count: String(signers.length || item.signerSummary.total) })}
        </h3>
        {detailLoading ? (
          <p className="text-xs text-subtle-foreground">{t('peek.signersLoading')}</p>
        ) : detailError ? (
          <ErrorText>{errorMessage(detailError)}</ErrorText>
        ) : signers.length === 0 ? (
          <p className="text-xs text-subtle-foreground">{t('peek.noSigners')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {signers.map((signer) => {
              const dueHere = signer.signerRole !== 'cc' && (signer.status === 'pending' || signer.status === 'viewed');
              return (
                <li key={signer.id} className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-xs">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{signer.name}</span>
                      <Badge variant="outline">
                        {t(SIGNER_ROLE_KEYS[signer.signerRole as keyof typeof SIGNER_ROLE_KEYS] ?? 'signer.roles.signer')}
                      </Badge>
                      <Badge
                        variant={
                          signer.status === 'signed'
                            ? 'success'
                            : signer.status === 'declined' || signer.status === 'voided' || signer.status === 'expired'
                              ? 'destructive'
                              : signer.status === 'waiting'
                                ? 'outline'
                                : 'secondary'
                        }
                      >
                        {t(SIGNER_STATUS_KEYS[signer.status as keyof typeof SIGNER_STATUS_KEYS] ?? 'signer.statuses.pending')}
                      </Badge>
                    </div>
                    {signer.email ? <p className="truncate font-mono text-subtle-foreground">{signer.email}</p> : null}
                  </div>
                  {isActive && canStartInPerson && dueHere ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      loading={inPersonPendingSignerId === signer.id}
                      disabled={inPersonPendingSignerId !== null}
                      onClick={() => onStartInPerson(signer.id)}
                      data-testid="sign-peek-signer-in-person"
                    >
                      {t('actions.startInPerson')}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {obligation ? (
        <section className="space-y-2" data-testid="sign-peek-obligations">
          <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.obligationsSection')}</h3>
          <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-xs sm:grid-cols-2">
            {obligation.counterpartyName ? (
              <div>
                <dt className="text-subtle-foreground">{t('peek.counterparty')}</dt>
                <dd className="font-medium text-foreground">{obligation.counterpartyName}</dd>
              </div>
            ) : null}
            {obligation.contractValue !== null ? (
              <div>
                <dt className="text-subtle-foreground">{t('peek.contractValue')}</dt>
                <dd className="text-foreground">
                  <MoneyText>{f.money(obligation.contractValue, obligation.currency)}</MoneyText>
                </dd>
              </div>
            ) : null}
            {obligation.expiryDate ? (
              <div>
                <dt className="text-subtle-foreground">{t('peek.expiryDate')}</dt>
                <dd className="tabular-nums text-muted-foreground">{f.date(obligation.expiryDate)}</dd>
              </div>
            ) : null}
            {nextObligationDueDate || pendingObligationCount > 0 ? (
              <div>
                <dt className="text-subtle-foreground">{t('peek.nextObligation')}</dt>
                <dd className="flex flex-wrap items-center gap-1.5 tabular-nums text-muted-foreground">
                  {nextObligationDueDate ? <span>{f.date(nextObligationDueDate)}</span> : null}
                  {pendingObligationCount > 0 ? (
                    <Badge variant="secondary">{t('peek.pendingObligations', { count: String(pendingObligationCount) })}</Badge>
                  ) : null}
                </dd>
              </div>
            ) : null}
          </dl>
        </section>
      ) : null}

      <section className="space-y-2" data-testid="sign-peek-ai">
        <h3 className="text-xs font-semibold text-muted-foreground">{t('peek.aiSection', { name: COWORKER_ROSTER.gm })}</h3>
        <ProposalSurface proposed={hasAiSummary} className="space-y-2 p-3">
          <CoworkerAttribution
            coworker="gm"
            badgeLabel={hasAiSummary ? t('obligations.statusProposed') : undefined}
          />
          {hasAiSummary && aiAnalysis ? (
            <div className="space-y-1.5 text-xs">
              {aiAnalysis.summaryText ? <p className="text-muted-foreground">{aiAnalysis.summaryText}</p> : null}
              <div className="flex flex-wrap gap-1.5">
                <Badge variant={aiAnalysis.riskClauses.length > 0 ? 'warning' : 'secondary'}>
                  {t('peek.aiRiskClauses', { count: String(aiAnalysis.riskClauses.length) })}
                </Badge>
                <Badge variant="outline">
                  {t('peek.aiProposedFields', { count: String(aiAnalysis.proposedFields.length) })}
                </Badge>
              </div>
            </div>
          ) : (
            <p className="text-xs text-subtle-foreground">{t('peek.aiOff')}</p>
          )}
        </ProposalSurface>
      </section>
    </div>
  );
}

export function SignEnvelopesPage() {
  const t = useTranslations('sign');
  const common = useTranslations('common');
  const f = useFormat();
  const navigate = useNavigate();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };

  const renewalsSupported = typeof signApi.listRenewalEnvelopes === 'function';
  const pendingProposalsSupported = typeof signApi.listPendingObligationProposals === 'function';
  const initialFilters = readInitialWorkspaceFilters();
  const [tab, setTab] = useState<EnvelopeFilterTab>(initialFilters.tab);
  const [waitingView, setWaitingView] = useState<WaitingSubView>(initialFilters.waitingView);
  const [quickView, setQuickView] = useState<EnvelopeQuickView>(
    initialFilters.quickView === 'deposit_pending' && !renewalsSupported ? 'all' : initialFilters.quickView,
  );
  const [smartView, setSmartView] = useState<EnvelopeSmartView>(initialFilters.smartView);
  const [postSealApprovalItem, setPostSealApprovalItem] = useState<SignPostSealPendingItem | null>(null);
  const mountPostSealApprovalDrawer = useEverOpened(postSealApprovalItem !== null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFolderId, setActiveFolderId] = useState<string | null>(initialFilters.folderId);
  const [starredOnly, setStarredOnly] = useState<boolean>(initialFilters.starredOnly);
  const [stuckOnly, setStuckOnly] = useState<boolean>(initialFilters.stuckOnly);
  const [scheduledOnly, setScheduledOnly] = useState<boolean>(initialFilters.scheduledOnly);
  const [expiringSoonOnly, setExpiringSoonOnly] = useState<boolean>(initialFilters.expiringSoonOnly);
  const [dashboardNowMs, setDashboardNowMs] = useState<number | null>(null);
  const [pulseWindowDays, setPulseWindowDays] = useState<SignPulseWindowDays>(30);
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [fieldResponsesOpen, setFieldResponsesOpen] = useState(false);
  const [policyTrackerOpen, setPolicyTrackerOpen] = useState(false);
  const [monthlyRegisterOpen, setMonthlyRegisterOpen] = useState(false);
  const [batchReminderOpen, setBatchReminderOpen] = useState(false);
  const [batchReminderSource, setBatchReminderSource] = useState<'selection' | 'all'>('selection');
  const [onboardingPacketOpen, setOnboardingPacketOpen] = useState(false);
  const mountAnalyticsDrawer = useEverOpened(analyticsOpen);
  const mountFieldResponsesDrawer = useEverOpened(fieldResponsesOpen);
  const mountPolicyTracker = useEverOpened(policyTrackerOpen);
  const mountMonthlyRegister = useEverOpened(monthlyRegisterOpen);
  const mountBatchReminder = useEverOpened(batchReminderOpen);
  const mountOnboardingPacketDrawer = useEverOpened(onboardingPacketOpen);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const fieldResponsesTriggerRef = useRef<HTMLButtonElement | null>(null);
  const toolsMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingCreateFromUrlRef = useRef<boolean>(initialFilters.createRequested);
  const [pulseBriefOpen, setPulseBriefOpen] = useState<boolean>(false);
  const [pulseVyBrief, setPulseVyBrief] = useState<SignPipelinePulseBriefResult | null>(null);
  const [moveFolderTarget, setMoveFolderTarget] = useState<SignEnvelopeSummary | null>(null);
  const [archiveOrganizerOpen, setArchiveOrganizerOpen] = useState(false);
  const [bulkTargetFolderId, setBulkTargetFolderId] = useState<string>('');
  const [archiveYear, setArchiveYear] = useState<'all' | number>('all');
  const [archiveQuarter, setArchiveQuarter] = useState<ArchiveQuarterFilter>('all');
  const [archiveFiling, setArchiveFiling] = useState<ArchiveFilingFilter>('all');
  const [archiveOrigin, setArchiveOrigin] = useState<ArchiveOriginFilter>('all');
  const [voidTarget, setVoidTarget] = useState<SignEnvelopeSummary | null>(null);
  const [starPendingId, setStarPendingId] = useState<string | null>(null);
  const [selectedEnvelopeIds, setSelectedEnvelopeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkActionPending, setBulkActionPending] = useState<'star' | 'remind' | 'moveFolder' | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialSelfSign, setCreateInitialSelfSign] = useState(false);
  const [archiveExternalOpen, setArchiveExternalOpen] = useState(false);
  const [bulkArchiveOpen, setBulkArchiveOpen] = useState(false);
  const [kioskQueueState, setKioskQueueState] = useState<{
    envelopes: SignEnvelopeSummary[];
    skipSetup: boolean;
  } | null>(null);
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [pendingDocxNotices, setPendingDocxNotices] = useState<CreatedDocxListNotice[]>(() =>
    listPendingDocxListNotices(slug, null),
  );
  const pendingDocxNoticesRef = useRef(pendingDocxNotices);
  pendingDocxNoticesRef.current = pendingDocxNotices;
  const [verifiedNoticeSessions, setVerifiedNoticeSessions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [authVerifyEpoch, setAuthVerifyEpoch] = useState(0);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffInitialPair, setDiffInitialPair] = useState<{
    v1EnvelopeId: string;
    v2EnvelopeId: string;
    envelopes: readonly CounterpartyCompareEnvelopeOption[];
  } | null>(null);
  const [drafterOpen, setDrafterOpen] = useState(false);
  const [drafterInitialKind, setDrafterInitialKind] = useState<SignStarterTemplateKind | undefined>(undefined);
  const [dossierOpen, setDossierOpen] = useState(false);
  const [teamDigestOpen, setTeamDigestOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const navShortcutChordRef = useRef<SignNavChordState>(INITIAL_SIGN_NAV_CHORD_STATE);
  const [followupTarget, setFollowupTarget] = useState<{
    parentEnvelopeId: string;
    parentTitle: string;
    defaultRelationshipKind?: SignFollowupRelationshipKind | undefined;
    parentEffectiveDate?: string | null | undefined;
    defaultExpiryDate?: string | null | undefined;
    defaultContractValue?: string | null | undefined;
    defaultCurrency?: string | null | undefined;
  } | null>(null);
  const [renewalAddendumEntry, setRenewalAddendumEntry] = useState<SignObligationRenewalListItem | null>(null);
  const [sharedLinkDialog, setSharedLinkDialog] = useState<{ title: string; url: string } | null>(null);
  const [pendingRowAction, setPendingRowAction] = useState<{
    id: string;
    kind: 'zalo' | 'zaloRemind' | 'remind' | 'sealed' | 'duplicate';
  } | null>(null);
  const [inPersonModal, setInPersonModal] = useState<{
    envelopeId: string;
    envelopeTitle: string;
    signerId: string;
    signerName: string;
    session: { url: string; expiresAt: string } | null;
  } | null>(null);
  const inPersonReqRef = useRef(0);
  const rowActionReqRef = useRef(0);
  const bulkActionReqRef = useRef(0);
  const docxNoticeReqRef = useRef(0);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const mountedRef = useRef(true);
  const prevUserIdRef = useRef<string | null>(null);
  const prevSlugForResetRef = useRef(slug);
  const listContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const slugChanged = prevSlugForResetRef.current !== slug;
    prevSlugForResetRef.current = slug;
    inPersonReqRef.current += 1;
    rowActionReqRef.current += 1;
    bulkActionReqRef.current += 1;
    docxNoticeReqRef.current += 1;
    setInPersonModal(null);
    setSharedLinkDialog(null);
    setDroppedFile(null);
    setIsDragOver(false);
    setPendingDocxNotices(listPendingDocxListNotices(slug, null));
    setVerifiedNoticeSessions(new Set());
    setDiffOpen(false);
    setDrafterOpen(false);
    setFollowupTarget(null);
    setRenewalAddendumEntry(null);
    setMoveFolderTarget(null);
    setArchiveOrganizerOpen(false);
    setFieldResponsesOpen(false);
    setShortcutsOpen(false);
    navShortcutChordRef.current = INITIAL_SIGN_NAV_CHORD_STATE;
    setLiveAnnouncement('');
    if (slugChanged) {
      setCreateOpen(false);
      setCreateInitialSelfSign(false);
      setScheduledOnly(false);
      setExpiringSoonOnly(false);
      setQuickView('all');
      setSmartView('all');
      pendingCreateFromUrlRef.current = false;
    }
    setBulkTargetFolderId('');
    setArchiveYear('all');
    setArchiveQuarter('all');
    setArchiveFiling('all');
    setArchiveOrigin('all');
    setVoidTarget(null);
    setPostSealApprovalItem(null);
    setSelectedEnvelopeIds(new Set());
    setBulkActionPending(null);
    setPendingRowAction(null);
    setVyBrief(null);
    setPulseVyBrief(null);
    setPulseBriefOpen(false);
    setRadarFilter('all');
    const unsubscribePendingStore = subscribePendingDocxListNotices(() => {
      if (!cancelled && mountedRef.current) {
        setPendingDocxNotices(listPendingDocxListNotices(slug, null));
      }
    });
    return () => {
      cancelled = true;
      unsubscribePendingStore();
    };
  }, [slug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inPersonReqRef.current += 1;
      rowActionReqRef.current += 1;
      bulkActionReqRef.current += 1;
      docxNoticeReqRef.current += 1;
    };
  }, []);

  const isSameActiveOrgContext = (capturedSlug: string | undefined, capturedReqId: number): boolean => {
    if (!mountedRef.current) return false;
    if (docxNoticeReqRef.current !== capturedReqId) return false;
    if ((activeSlugRef.current ?? '') !== (capturedSlug ?? '')) return false;
    const liveOrg = typeof getCurrentOrg === 'function' ? getCurrentOrg() : null;
    if (liveOrg !== null && capturedSlug && liveOrg !== capturedSlug) return false;
    return true;
  };

  const hasMeQuery = Boolean((orpc as { me?: { get?: { queryOptions?: () => unknown } } }).me?.get?.queryOptions);
  const meQuery = useQuery(
    hasMeQuery
      ? orpc.me.get.queryOptions()
      : { queryKey: ['me', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  const hasOrgQuery = Boolean((orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions);
  const orgQuery = useQuery(
    hasOrgQuery
      ? orpc.org.get.queryOptions()
      : { queryKey: ['org', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  const currentOrgInfo = meQuery.data?.orgs.find((o) => o.slug === slug);
  const defaultPartyAName = currentOrgInfo?.name ?? '';
  const roleHere = currentOrgInfo?.role ?? orgQuery.data?.role ?? null;
  const currentUserId = meQuery.data?.userId ?? null;

  useEffect(() => {
    const prev = prevUserIdRef.current;
    prevUserIdRef.current = currentUserId;
    if (prev !== null && prev !== currentUserId) {
      docxNoticeReqRef.current += 1;
      setVerifiedNoticeSessions(new Set());
    }
  }, [currentUserId, slug]);

  useEffect(() => {
    if (pendingDocxNotices.length === 0) {
      setVerifiedNoticeSessions((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    let cancelled = false;
    let verifying = true;
    let activeVerifiedSessionId: string | null = null;
    setVerifiedNoticeSessions(new Set());
    void reconcilePendingDocxNoticesWithSession({
      pendingNotices: pendingDocxNotices,
      currentUserId,
      readVerifiedSessionId: async () => (await readVerifiedSession()).sessionId,
      isStillCurrent: () => !cancelled,
      onMismatchSessionId: (liveSessionId) => {
        if (cancelled) return;
        clearPendingDocxListNotices({ mismatchSessionId: liveSessionId });
        setPendingDocxNotices((prevList) => {
          const filtered = prevList.filter((n) => !n.sessionId || n.sessionId === liveSessionId);
          return filtered.length === prevList.length ? prevList : filtered;
        });
      },
      onStaleUserCache: () => {
        if (cancelled) return;
        void queryClient.invalidateQueries({ queryKey: orpc.me.get.queryKey() });
      },
    })
      .then(({ verifiedSessionId }) => {
        verifying = false;
        if (cancelled) return;
        activeVerifiedSessionId = verifiedSessionId;
        setVerifiedNoticeSessions(verifiedSessionId ? new Set([verifiedSessionId]) : new Set());
      })
      .catch(() => {
        verifying = false;
        activeVerifiedSessionId = null;
        if (!cancelled) setVerifiedNoticeSessions(new Set());
      });

    const unsubscribeAuth = subscribeSignAuthStateChange((event, nextSessionId) => {
      if (cancelled) return;
      if (event === 'SIGNED_OUT') {
        clearAllCreatedDocxWarnings();
        setVerifiedNoticeSessions(new Set());
        setPendingDocxNotices([]);
        return;
      }
      activeVerifiedSessionId = null;
      setVerifiedNoticeSessions(new Set());
      if (nextSessionId) {
        clearPendingDocxListNotices({ mismatchSessionId: nextSessionId });
        setPendingDocxNotices((prevList) => {
          const filtered = prevList.filter((n) => !n.sessionId || n.sessionId === nextSessionId);
          return filtered.length === prevList.length ? prevList : filtered;
        });
      }
      setAuthVerifyEpoch((v) => v + 1);
    });
    const onFocus = () => {
      if (cancelled || verifying) return;
      void readVerifiedSession()
        .then(({ sessionId: liveSessionId }) => {
          if (cancelled) return;
          if (liveSessionId && activeVerifiedSessionId === liveSessionId) {
            return;
          }
          activeVerifiedSessionId = null;
          setVerifiedNoticeSessions(new Set());
          if (liveSessionId) {
            clearPendingDocxListNotices({ mismatchSessionId: liveSessionId });
            setPendingDocxNotices((prevList) => {
              const filtered = prevList.filter((n) => !n.sessionId || n.sessionId === liveSessionId);
              return filtered.length === prevList.length ? prevList : filtered;
            });
          }
          setAuthVerifyEpoch((v) => v + 1);
        })
        .catch(() => {
          if (!cancelled) {
            activeVerifiedSessionId = null;
            setVerifiedNoticeSessions(new Set());
            setAuthVerifyEpoch((v) => v + 1);
          }
        });
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus);
    }
    return () => {
      cancelled = true;
      unsubscribeAuth();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus);
      }
    };
  }, [pendingDocxNotices, currentUserId, authVerifyEpoch]);

  const readCurrentSessionIdStrict = async (): Promise<string | null> => (await readVerifiedSession()).sessionId;

  const resolveScopeForSlug = async (
    targetSlug: string,
    expectedSessionId?: string | null,
  ): Promise<{ orgId: string | null; userId: string | null; sessionId: string | null } | null> => {
    try {
      return await fetchUserScopeForSession(targetSlug, expectedSessionId);
    } catch {
      return null;
    }
  };
  const hasAuthRole = Boolean(meQuery.data || orgQuery.data);
  const canWriteSign = hasAuthRole && Boolean(roleHere && roleHere !== 'viewer');
  const canAskVy = canWriteSign;
  const canManageEnvelope = (item: Pick<SignEnvelopeSummary, 'createdBy'>): boolean => {
    if (meQuery.data) {
      return canManageEnvelopeLinks({
        role: roleHere,
        userId: currentUserId,
        createdBy: item.createdBy,
      });
    }
    if (orgQuery.data) {
      return orgQuery.data.role === 'owner' || orgQuery.data.role === 'admin';
    }
    return false;
  };
  // Meeting-minutes envelopes are read by all meeting readers, but only creators, owners, or admins may act on them (#4530).
  const canActOnEnvelope = (item: Pick<SignEnvelopeSummary, 'createdBy' | 'sourceKind'>): boolean =>
    canWriteSign && (item.sourceKind !== 'meeting_minutes' || canManageEnvelope(item));
  const canCreateFollowupFor = (item: Pick<SignEnvelopeSummary, 'sourceKind' | 'status'>): boolean =>
    canWriteSign &&
    item.status === 'completed' &&
    item.sourceKind !== 'meeting_minutes' &&
    (item.sourceKind !== 'hr_contract' || roleHere === 'owner' || roleHere === 'admin');
  const canVoidRow = (item: Pick<SignEnvelopeSummary, 'createdBy' | 'status'>): boolean =>
    (item.status === 'draft' || item.status === 'sent' || item.status === 'in_progress') &&
    canVoidEnvelope({
      role: roleHere,
      userId: currentUserId,
      createdBy: item.createdBy,
    });
  const isRenewalsTab = tab === 'renewals';
  const isCounterpartiesTab = tab === 'counterparties';
  const isReceivablesTab = tab === 'receivables';
  const isWaitingTab = tab === 'waiting';
  const isCompletedTab = tab === 'completed';

  useEffect(() => {
    syncWorkspaceFiltersToUrl({
      tab,
      folderId: activeFolderId,
      starredOnly,
      stuckOnly,
      scheduledOnly,
      expiringSoonOnly,
      waitingView,
      quickView,
      smartView,
    });
    setSelectedEnvelopeIds(new Set());
  }, [tab, activeFolderId, starredOnly, stuckOnly, scheduledOnly, expiringSoonOnly, waitingView, quickView, smartView]);

  useEffect(() => {
    setDashboardNowMs(Date.now());
    const timer = setInterval(() => setDashboardNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [slug, tab]);

  useEffect(() => {
    if (!pendingCreateFromUrlRef.current || !canWriteSign) return;
    pendingCreateFromUrlRef.current = false;
    setDroppedFile(null);
    setCreateOpen(true);
    if (typeof window !== 'undefined' && window.location && typeof window.history?.replaceState === 'function') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('create')) {
        url.searchParams.delete('create');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      }
    }
  }, [canWriteSign]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const applySidebarSearch = (detail: SignSidebarShortcutSearch) => {
      if (detail.create === '1') {
        if (canWriteSign) {
          setDroppedFile(null);
          setCreateOpen(true);
        }
        return;
      }
      setStuckOnly(false);
      setQuickView('all');
      setSmartView('all');
      if (detail.folder) {
        setActiveFolderId(detail.folder);
        setStarredOnly(false);
        setScheduledOnly(false);
        setExpiringSoonOnly(false);
        setTab('all');
        return;
      }
      if (detail.starred === '1') {
        setActiveFolderId(null);
        setStarredOnly(true);
        setScheduledOnly(false);
        setExpiringSoonOnly(false);
        setTab('all');
        return;
      }
      setActiveFolderId(null);
      setStarredOnly(false);
      setScheduledOnly(detail.scheduled === '1');
      setExpiringSoonOnly(detail.expiringSoon === '1');
      setTab(detail.tab && VALID_TABS.has(detail.tab) ? (detail.tab as EnvelopeFilterTab) : 'all');
    };
    const onSidebarNav = (event: Event) => {
      const detail = (event as CustomEvent<SignSidebarShortcutSearch>).detail;
      if (detail) applySidebarSearch(detail);
    };
    const onPopState = () => {
      const next = readInitialWorkspaceFilters();
      setTab(next.tab);
      setActiveFolderId(next.folderId);
      setStarredOnly(next.starredOnly);
      setStuckOnly(next.stuckOnly);
      setScheduledOnly(next.scheduledOnly);
      setExpiringSoonOnly(next.expiringSoonOnly);
      setWaitingView(next.waitingView);
      setQuickView(
        next.quickView === 'deposit_pending' && !renewalsSupported ? 'all' : next.quickView,
      );
      setSmartView(next.smartView);
      if (next.createRequested && canWriteSign) {
        setDroppedFile(null);
        setCreateOpen(true);
      }
    };
    window.addEventListener(SIGN_SIDEBAR_NAV_EVENT, onSidebarNav);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener(SIGN_SIDEBAR_NAV_EVENT, onSidebarNav);
      window.removeEventListener('popstate', onPopState);
    };
  }, [canWriteSign]);

  const hasBlockingModalOpen =
    createOpen ||
    Boolean(inPersonModal) ||
    Boolean(sharedLinkDialog) ||
    diffOpen ||
    drafterOpen ||
    dossierOpen ||
    teamDigestOpen ||
    archiveExternalOpen ||
    bulkArchiveOpen ||
    Boolean(followupTarget) ||
    Boolean(renewalAddendumEntry) ||
    Boolean(moveFolderTarget) ||
    archiveOrganizerOpen ||
    Boolean(voidTarget) ||
    Boolean(kioskQueueState) ||
    analyticsOpen ||
    fieldResponsesOpen ||
    policyTrackerOpen ||
    monthlyRegisterOpen ||
    batchReminderOpen ||
    onboardingPacketOpen;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKeyDown = (event: KeyboardEvent) => {
      const hasOpenDomOverlay =
        !shortcutsOpen &&
        typeof document !== 'undefined' &&
        typeof document.querySelector === 'function' &&
        Boolean(document.querySelector(OVERLAY_GUARD_SELECTOR));
      const result = resolveSignNavShortcut(event, navShortcutChordRef.current, {
        modalOpen: hasBlockingModalOpen || shortcutsOpen || hasOpenDomOverlay,
        shortcutsDialogOpen: shortcutsOpen,
      });
      navShortcutChordRef.current = result.nextChord;
      if (!result.action) return;

      if (result.action === 'new_envelope') {
        if (!canWriteSign) return;
        event.preventDefault();
        setCreateInitialSelfSign(false);
        setDroppedFile(null);
        setCreateOpen(true);
        setLiveAnnouncement(t('navShortcuts.announceNewEnvelope'));
        return;
      }

      if (result.action === 'toggle_cheatsheet') {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return;
      }

      if (result.action === 'focus_search') {
        const searchInput =
          typeof document !== 'undefined' && typeof document.getElementById === 'function'
            ? (document.getElementById('sign-vault-question-input') as HTMLInputElement | null)
            : null;
        if (searchInput && typeof searchInput.focus === 'function') {
          event.preventDefault();
          searchInput.focus();
          if (typeof searchInput.select === 'function') {
            searchInput.select();
          }
        }
        return;
      }

      if (result.action === 'go_envelopes') {
        event.preventDefault();
        setTab('all');
        setActiveFolderId(null);
        setStarredOnly(false);
        setStuckOnly(false);
        setScheduledOnly(false);
        setExpiringSoonOnly(false);
        setQuickView('all');
        setSmartView('all');
        setLiveAnnouncement(t('navShortcuts.announceGoEnvelopes'));
        return;
      }

      if (result.action === 'go_templates') {
        if (!slug) return;
        event.preventDefault();
        setLiveAnnouncement(t('navShortcuts.announceGoTemplates'));
        void navigate({ to: '/$slug/sign/templates', params: { slug } });
        return;
      }

      if (result.action === 'go_renewals') {
        event.preventDefault();
        setStuckOnly(false);
        setScheduledOnly(false);
        setExpiringSoonOnly(false);
        setQuickView('all');
        setSmartView('all');
        setTab('renewals');
        setLiveAnnouncement(t('navShortcuts.announceGoRenewals'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canWriteSign, hasBlockingModalOpen, navigate, shortcutsOpen, slug, t]);

  const pulseSupported = typeof signApi.getEnvelopePulse === 'function';
  const pulseQuery = useQuery({
    queryKey: ['sign', 'pulse', slug, pulseWindowDays],
    queryFn: () => signApi.getEnvelopePulse({ windowDays: pulseWindowDays }),
    enabled: pulseSupported,
  });

  const pulseBriefMutation = useMutation({
    mutationFn: ({
      windowDays,
      language,
    }: {
      capturedSlug: string | undefined;
      windowDays: SignPulseWindowDays;
      language: 'vi' | 'en';
    }) => signApi.getPipelinePulseBrief({ windowDays, language }),
    onSuccess: (res, variables) => {
      if (activeSlugRef.current !== variables.capturedSlug) return;
      setPulseVyBrief(res);
    },
    onError: (err, variables) => {
      if (activeSlugRef.current !== variables.capturedSlug) return;
      toast(errorMessage(err), 'error');
    },
  });

  const foldersSupported = typeof signApi.listFolders === 'function';
  const foldersQuery = useQuery({
    queryKey: ['sign', 'folders', slug],
    queryFn: () => signApi.listFolders(),
    enabled: foldersSupported,
  });
  const folders = foldersQuery.data?.items ?? [];

  const hasListSubFilter = Boolean(activeFolderId) || starredOnly || stuckOnly;
  const envelopesQuery = useQuery({
    queryKey: hasListSubFilter
      ? ([
          'sign',
          'envelopes',
          slug,
          tab,
          activeFolderId ?? '',
          starredOnly ? 'starred' : '',
          stuckOnly ? 'stuck48h' : '',
        ] as const)
      : (['sign', 'envelopes', slug, tab] as const),
    queryFn: () =>
      hasListSubFilter
        ? fetchEnvelopesForTab(tab, {
            folderId: activeFolderId,
            starredOnly,
            stuckViewed48h: stuckOnly,
          })
        : fetchEnvelopesForTab(tab),
    enabled: !isRenewalsTab && !isCounterpartiesTab,
  });

  const refreshFoldersAndEnvelopes = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['sign', 'folders'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
      queryClient.invalidateQueries({ queryKey: ['sign', 'envelope'] }),
    ]);
  };

  const handleToggleStar = async (item: SignEnvelopeSummary) => {
    if (starPendingId === item.id) return;
    setStarPendingId(item.id);
    try {
      const nextStarred = !item.starred;
      await signApi.setEnvelopeStar({ envelopeId: item.id, starred: nextStarred });
      toast(nextStarred ? t('starred.starredToast') : t('starred.unstarredToast'));
      await refreshFoldersAndEnvelopes();
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setStarPendingId((prev) => (prev === item.id ? null : prev));
    }
  };

  const allEnvelopesQuery = useQuery({
    queryKey: ['sign', 'envelopes', slug, 'all'],
    queryFn: () => fetchEnvelopesForTab('all'),
  });

  const locale = useLocale();
  const [radarFilter, setRadarFilter] = useState<RadarFilterKind>('all');
  const [vyBrief, setVyBrief] = useState<SignRenewalBriefResult | null>(null);
  const renewalsQuery = useQuery({
    queryKey: ['sign', 'renewals', slug],
    queryFn: () => signApi.listRenewalEnvelopes({ limit: 100 }),
    enabled: renewalsSupported,
  });
  const pendingProposalsQuery = useQuery({
    queryKey: ['sign', 'pending-proposals', slug],
    queryFn: () => signApi.listPendingObligationProposals({ limit: 100 }),
    enabled: pendingProposalsSupported,
  });
  const renewalBriefMutation = useMutation({
    mutationFn: ({ language }: { capturedSlug: string | undefined; language: 'vi' | 'en' }) =>
      signApi.getRenewalBrief({ language }),
    onSuccess: (res, variables) => {
      if (activeSlugRef.current !== variables.capturedSlug) return;
      setVyBrief(res);
    },
    onError: (err, variables) => {
      if (activeSlugRef.current !== variables.capturedSlug) return;
      toast(errorMessage(err), 'error');
    },
  });

  const handleCopyDepositReminder = async (deposit: SignRadarDepositItem) => {
    const text = buildDepositReminderCopy(deposit, f.money, f.date, (key, values) => t(key as never, values as never));
    if (await copyTextToClipboard(text)) {
      toast(t('radar.remindCopiedToast'));
    } else {
      toast(t('radar.remindCopyFailed'), 'error');
    }
  };

  const getDueSigners = <
    T extends { id: string; signerRole: string; status: string; deliveryMode: string; email: string | null },
  >(
    signers: readonly T[],
  ): T[] => signers.filter((s) => s.signerRole !== 'cc' && (s.status === 'pending' || s.status === 'viewed'));

  const copyOrShowSignerLink = async (
    item: Pick<SignEnvelopeSummary, 'id' | 'title'>,
    signerId: string,
    copiedToast: string,
    reqId: number,
  ) => {
    const minted = await signApi.createSignerLink(item.id, signerId);
    if (rowActionReqRef.current !== reqId) return;
    const url = buildSigningUrl(minted.token);
    if (await copyTextToClipboard(url)) {
      if (rowActionReqRef.current === reqId) toast(copiedToast);
    } else if (rowActionReqRef.current === reqId) {
      setInPersonModal(null);
      setSharedLinkDialog({ title: item.title, url });
    }
  };

  const handleCopyZaloLink = async (item: SignEnvelopeSummary) => {
    if (!canManageEnvelope(item)) return;
    const reqId = rowActionReqRef.current + 1;
    rowActionReqRef.current = reqId;
    setPendingRowAction({ id: item.id, kind: 'zalo' });
    try {
      const detail = await signApi.getEnvelope(item.id);
      if (rowActionReqRef.current !== reqId) return;
      const activeSigners = getDueSigners(detail.signers);
      const dueSigner =
        activeSigners.find((s) => s.deliveryMode === 'link') ?? activeSigners[0];
      if (!dueSigner) {
        toast(t('actions.noActiveSignerToast'));
        return;
      }
      await copyOrShowSignerLink(item, dueSigner.id, t('actions.linkCopiedToast'), reqId);
    } catch (error) {
      if (rowActionReqRef.current === reqId) toast(errorMessage(error), 'error');
    } finally {
      if (rowActionReqRef.current === reqId) {
        setPendingRowAction((prev) => (prev?.id === item.id && prev.kind === 'zalo' ? null : prev));
      }
    }
  };

  const isEnvelopeNotExpired = (item: Pick<SignEnvelopeSummary, 'expiresAt'>): boolean => {
    if (!item.expiresAt) return true;
    const expiresMs = Date.parse(item.expiresAt);
    return !Number.isFinite(expiresMs) || expiresMs > Date.now();
  };

  const handleCopyZaloReminder = async (
    item: Pick<SignEnvelopeSummary, 'id' | 'title' | 'sourceKind' | 'expiresAt' | 'createdBy'>,
  ) => {
    if (!canManageEnvelope(item) || isConfidentialSignSourceKind(item.sourceKind) || !isEnvelopeNotExpired(item)) {
      return;
    }
    const reqId = rowActionReqRef.current + 1;
    rowActionReqRef.current = reqId;
    setPendingRowAction({ id: item.id, kind: 'zaloRemind' });
    try {
      const detail = await signApi.getEnvelope(item.id);
      if (rowActionReqRef.current !== reqId) return;
      const activeSigners = getDueSigners(detail.signers).filter(
        (s) => !(s.userId && s.userId !== currentUserId),
      );
      const dueSigner =
        activeSigners.find((s) => s.deliveryMode === 'link') ?? activeSigners[0];
      if (!dueSigner) {
        toast(t('actions.noActiveSignerToast'));
        return;
      }
      const minted = await signApi.createSignerLink(item.id, dueSigner.id);
      if (rowActionReqRef.current !== reqId) return;
      const url = buildSigningUrl(minted.token);
      const draft = buildSignZaloRemindDraft({
        envelopeTitle: item.title,
        signerName: dueSigner.name,
        signingUrl: url,
        requireEmailOtp: dueSigner.requireEmailOtp,
        expiresAtText: item.expiresAt ? f.dateTime(item.expiresAt) : null,
        autoReminderCount: dueSigner.autoReminderCount,
        reminderMaxCount: detail.envelope.reminderMaxCount,
        locale: locale === 'en' ? 'en' : 'vi',
      });
      const textToCopy = draft.text || url;
      const copied = await copyTextToClipboard(textToCopy);
      if (copied && rowActionReqRef.current === reqId) {
        toast(t('actions.zaloReminderCopiedToast'));
      } else if (rowActionReqRef.current === reqId) {
        setInPersonModal(null);
        setSharedLinkDialog({ title: item.title, url });
      }
    } catch (error) {
      if (rowActionReqRef.current === reqId) toast(errorMessage(error), 'error');
    } finally {
      if (rowActionReqRef.current === reqId) {
        setPendingRowAction((prev) => (prev?.id === item.id && prev.kind === 'zaloRemind' ? null : prev));
      }
    }
  };

  const handleDuplicateEnvelope = async (item: SignEnvelopeSummary) => {
    if (!canWriteSign || isConfidentialSignSourceKind(item.sourceKind)) return;
    const reqId = rowActionReqRef.current + 1;
    rowActionReqRef.current = reqId;
    setPendingRowAction({ id: item.id, kind: 'duplicate' });
    try {
      const duplicated = await signApi.duplicateEnvelope({ envelopeId: item.id });
      if (rowActionReqRef.current !== reqId) return;
      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      toast(t('actions.duplicatedToast'));
      if (slug) {
        void navigate({
          to: '/$slug/sign/envelopes/$id',
          params: { slug, id: duplicated.envelopeId },
        });
      }
    } catch (error) {
      if (rowActionReqRef.current === reqId) toast(errorMessage(error), 'error');
    } finally {
      if (rowActionReqRef.current === reqId) {
        setPendingRowAction((prev) => (prev?.id === item.id && prev.kind === 'duplicate' ? null : prev));
      }
    }
  };

  const handleRemind = async (item: SignEnvelopeSummary) => {
    if (!canActOnEnvelope(item)) return;
    const reqId = rowActionReqRef.current + 1;
    rowActionReqRef.current = reqId;
    setPendingRowAction({ id: item.id, kind: 'remind' });
    try {
      const detail = await signApi.getEnvelope(item.id);
      if (rowActionReqRef.current !== reqId) return;
      const dueSigners = getDueSigners(detail.signers);
      if (dueSigners.length === 0) {
        toast(t('actions.noActiveSignerToast'));
        return;
      }
      const emailDue = dueSigners.filter((s) => s.deliveryMode === 'email' && Boolean(s.email));
      if (emailDue.length > 0) {
        if (emailDue.length === dueSigners.length) {
          await signApi.remindEnvelope(item.id);
        } else {
          for (const signer of emailDue) {
            if (rowActionReqRef.current !== reqId) return;
            await signApi.remindEnvelope(item.id, signer.id);
          }
        }
        if (rowActionReqRef.current === reqId) toast(t('actions.remindedToast'));
        return;
      }
      // Link-only reminders mint a raw signing token, so restrict them to creators, owners, and admins.
      if (!canManageEnvelope(item)) {
        toast(t('actions.noActiveSignerToast'));
        return;
      }
      const target = dueSigners.find((s) => s.deliveryMode === 'link') ?? dueSigners[0];
      if (!target) {
        toast(t('actions.noActiveSignerToast'));
        return;
      }
      await copyOrShowSignerLink(item, target.id, t('actions.remindUseLinkToast'), reqId);
    } catch (error) {
      if (rowActionReqRef.current === reqId) toast(errorMessage(error), 'error');
    } finally {
      if (rowActionReqRef.current === reqId) {
        setPendingRowAction((prev) => (prev?.id === item.id && prev.kind === 'remind' ? null : prev));
      }
    }
  };

  const handleDownloadSealed = async (item: SignEnvelopeSummary) => {
    const reqId = rowActionReqRef.current + 1;
    rowActionReqRef.current = reqId;
    setPendingRowAction({ id: item.id, kind: 'sealed' });
    try {
      const detail = await signApi.getEnvelope(item.id);
      if (rowActionReqRef.current !== reqId) return;
      const fileId = detail.envelope.sealedFileId;
      if (!fileId) return;
      const blob = await downloadSignFile(fileId);
      if (rowActionReqRef.current !== reqId) return;
      triggerBlobDownload(blob, `${item.certificateCode ?? item.id}-sealed.pdf`);
    } catch (error) {
      if (rowActionReqRef.current === reqId) toast(errorMessage(error), 'error');
    } finally {
      if (rowActionReqRef.current === reqId) {
        setPendingRowAction((prev) => (prev?.id === item.id && prev.kind === 'sealed' ? null : prev));
      }
    }
  };

  const items = envelopesQuery.data?.items ?? [];
  const filteredByTab = filterEnvelopesByTab(items, tab);
  const filtered =
    tab === 'actionNeeded' && scheduledOnly
      ? filteredByTab.filter((item) => isEnvelopeScheduled(item))
      : tab === 'actionNeeded' && expiringSoonOnly
        ? items.filter((item) => isEnvelopeExpiringSoon(item, dashboardNowMs))
        : filteredByTab;
  const archiveYears = collectArchiveYears(filtered, getCurrentVietnamYear());
  const effectiveArchiveYear: 'all' | number =
    archiveYear === 'all' || archiveYears.includes(archiveYear) ? archiveYear : 'all';
  const hasArchiveFilter =
    effectiveArchiveYear !== 'all' || archiveQuarter !== 'all' || archiveFiling !== 'all' || archiveOrigin !== 'all';
  const baseEnvelopes = isCompletedTab
    ? filterArchiveEnvelopes(filtered, {
        year: effectiveArchiveYear,
        quarter: archiveQuarter,
        filing: archiveFiling,
        origin: archiveOrigin,
      })
    : filtered;
  const renewalItems: readonly SignObligationRenewalListItem[] = renewalsQuery.data?.items ?? [];
  const depositItems: readonly SignRadarDepositItem[] = renewalsQuery.data?.deposits ?? [];
  const pendingProposalItems: readonly SignObligationPendingProposalItem[] =
    pendingProposalsQuery.data?.items ?? [];
  const pendingProposalsTotalCount = pendingProposalsQuery.data?.totalCount ?? pendingProposalItems.length;
  const depositPendingEnvelopeIds = useMemo(
    () => new Set(depositItems.map((dep) => dep.envelopeId)),
    [depositItems],
  );
  const quickViewOptions = useMemo(
    () => ({
      nowMs: dashboardNowMs,
      depositPendingEnvelopeIds,
    }),
    [dashboardNowMs, depositPendingEnvelopeIds],
  );
  const quickViewCounts = useMemo(
    () => computeEnvelopeQuickViewCounts(baseEnvelopes, quickViewOptions),
    [baseEnvelopes, quickViewOptions],
  );
  const quickViewFiltered = useMemo(
    () => filterEnvelopesByQuickView(baseEnvelopes, quickView, quickViewOptions),
    [baseEnvelopes, quickView, quickViewOptions],
  );
  const pendingPostSealQuery = useQuery({
    queryKey: ['sign', 'post-seal-pending-list', slug],
    queryFn: () => signApi.listPendingPostSeal({ limit: 100 }),
    enabled: Boolean(slug && typeof signApi.listPendingPostSeal === 'function'),
    retry: false,
  });
  const pendingPostSealItems: readonly SignPostSealPendingItem[] = pendingPostSealQuery.data?.items ?? [];
  const filteredPendingPostSealItems = useMemo(
    () => filterPendingPostSealItems(pendingPostSealItems, searchQuery),
    [pendingPostSealItems, searchQuery],
  );
  const pendingPostSealEnvelopeIds = useMemo(
    () => new Set(pendingPostSealItems.map((item) => item.envelopeId)),
    [pendingPostSealItems],
  );
  const smartViewOptions = useMemo(
    () => ({ nowMs: dashboardNowMs, pendingPostSealEnvelopeIds }),
    [dashboardNowMs, pendingPostSealEnvelopeIds],
  );
  const smartViewCounts = useMemo(
    () => ({
      ...computeEnvelopeSmartViewCounts(quickViewFiltered, smartViewOptions),
      pending_post_seal: pendingPostSealItems.length,
    }),
    [quickViewFiltered, smartViewOptions, pendingPostSealItems.length],
  );
  const smartViewFiltered = useMemo(
    () => filterEnvelopesBySmartView(quickViewFiltered, smartView, smartViewOptions),
    [quickViewFiltered, smartView, smartViewOptions],
  );
  const renewalMetadataByEnvelopeId = useMemo(() => {
    const map = new Map<string, SearchableEnvelopeMetadata>();
    for (const entry of renewalItems) {
      if (entry.obligation.counterpartyName) {
        map.set(entry.envelope.id, { counterpartyName: entry.obligation.counterpartyName });
      }
    }
    return map;
  }, [renewalItems]);
  const hasSearchQuery = !classifyEnvelopeSearchQuery(searchQuery).isEmpty;
  const displayedEnvelopes = useMemo(
    () => filterEnvelopesByMstSearch(smartViewFiltered, searchQuery, renewalMetadataByEnvelopeId),
    [smartViewFiltered, searchQuery, renewalMetadataByEnvelopeId],
  );
  const radarSummary = renewalsQuery.data?.summary;
  const overviewEnvelopes = tab === 'all' ? items : (allEnvelopesQuery.data?.items ?? items);
  const dashboardCounts = computeDashboardStatusCounts(
    overviewEnvelopes,
    renewalItems.length + depositItems.length,
    dashboardNowMs,
  );
  const greetingName = extractGreetingFirstName(meQuery.data?.email);
  const greetingTitle = greetingName
    ? t('dashboardV2.greetingNamed', { name: greetingName })
    : t('dashboardV2.greetingFallback');
  const dashboardSummary = formatDashboardSummaryLine(dashboardCounts, {
    allClear: t('dashboardV2.summaryAllClear'),
    actionNeeded: (count) => t('dashboardV2.summaryActionNeeded', { count: String(count) }),
    expiringSoon: (count) => t('dashboardV2.summaryExpiringSoon', { count: String(count) }),
    scheduled: (count) => t('dashboardV2.summaryScheduled', { count: String(count) }),
  });
  const gmName = COWORKER_ROSTER.gm;
  const visibleEnvelopes = useMemo<readonly SignEnvelopeSummary[]>(
    () =>
      isRenewalsTab
        ? (renewalsQuery.data?.items ?? [])
            .map((entry): SignEnvelopeSummary | null | undefined => entry.envelope)
            .filter((env): env is SignEnvelopeSummary => env != null)
        : displayedEnvelopes,
    [isRenewalsTab, renewalsQuery.data?.items, displayedEnvelopes],
  );
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const orgMatchesSlug = Boolean(slug && orgQuery.data?.slug === slug);
  const showWarmableList =
    !isCounterpartiesTab &&
    !isReceivablesTab &&
    !(isWaitingTab && waitingView === 'signers') &&
    smartView !== 'pending_post_seal';
  const activeListQueryReady = isRenewalsTab
    ? !renewalsQuery.isPending &&
      !renewalsQuery.isFetching &&
      !renewalsQuery.isPlaceholderData &&
      !renewalsQuery.error &&
      Array.isArray(renewalsQuery.data?.items)
    : !envelopesQuery.isPending &&
      !envelopesQuery.isFetching &&
      !envelopesQuery.isPlaceholderData &&
      !envelopesQuery.error &&
      Array.isArray(envelopesQuery.data?.items);
  const listReadyForWarm =
    showWarmableList &&
    orgMatchesSlug &&
    activeListQueryReady &&
    typeof signApi.getEnvelope === 'function';
  const idleWarmIds = useMemo(
    () => (showWarmableList ? selectIdleWarmEnvelopeIds(visibleEnvelopes) : []),
    [showWarmableList, visibleEnvelopes],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;
  const warmFilterKey = JSON.stringify({
    slug,
    tab,
    waitingView,
    quickView,
    smartView,
    searchQuery,
    activeFolderId,
    starredOnly,
    stuckOnly,
    scheduledOnly,
    expiringSoonOnly,
    effectiveArchiveYear,
    archiveQuarter,
    archiveFiling,
    archiveOrigin,
  });

  // Hover/focus intent prefetching is already handled by router.tsx (`defaultPreload: 'intent'`, 120 ms).
  // Idle-warm `sign.envelope.get` for up to 2 visible envelopes (preferring active/pending) using the
  // exact query key rendered/blocked on by `sign-envelope-detail.tsx` (`['sign', 'envelope', id]`).
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleSignWarm({
      ids: targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) => {
        const normalizedId = normalizeSignEnvelopeId(targetId);
        if (!normalizedId) return Promise.resolve();
        if (activeSlugRef.current !== originSlug) return Promise.resolve();
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return Promise.resolve();
        return prefetchSignEnvelope(
          {
            queryClient: activeQueryClient,
            orgSlug: originSlug,
            getCurrentOrg: () => {
              if (getCacheEpoch(activeQueryClient) !== originEpoch) return null;
              return captureCurrentOrg();
            },
            getQueryOptions: (id) => ({
              queryKey: signEnvelopeGetQueryKey(id),
              queryFn: () => signApi.getEnvelope(id, originSlug),
            }),
            getEpoch: () => getCacheEpoch(activeQueryClient),
            ignoreInvalidatedWithinStaleTime: true,
          },
          normalizedId,
        );
      },
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    warmFilterKey,
    idleWarmKey,
  ]);

  const handleQuickDropzoneDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleQuickDropzoneDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const handleQuickDropzoneDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    if (!file) return;
    setDroppedFile(file);
    setCreateOpen(true);
  };

  const overviewStatCards: ReadonlyArray<{
    key: 'actionNeeded' | 'waiting' | 'scheduled' | 'expiringSoon' | 'completed' | 'renewals';
    tab: EnvelopeFilterTab;
    label: string;
    count: number;
  }> = [
    {
      key: 'actionNeeded',
      tab: 'actionNeeded',
      label: t('overviewStats.actionNeeded'),
      count: dashboardCounts.actionNeeded,
    },
    {
      key: 'waiting',
      tab: 'waiting',
      label: t('overviewStats.waiting'),
      count: dashboardCounts.waiting,
    },
    {
      key: 'scheduled',
      tab: 'actionNeeded',
      label: t('dashboardV2.statScheduled'),
      count: dashboardCounts.scheduled,
    },
    {
      key: 'expiringSoon',
      tab: 'actionNeeded',
      label: t('dashboardV2.statExpiringSoon'),
      count: dashboardCounts.expiringSoon,
    },
    {
      key: 'completed',
      tab: 'completed',
      label: t('overviewStats.completed'),
      count: dashboardCounts.completed,
    },
    {
      key: 'renewals',
      tab: 'renewals',
      label: t('overviewStats.renewals'),
      count: dashboardCounts.renewals,
    },
  ];

  const selectedEnvelopes = displayedEnvelopes.filter((item) => selectedEnvelopeIds.has(item.id));
  const selectedMovableEnvelopes = selectedEnvelopes.filter((item) => canActOnEnvelope(item));
  const bulkMoveBatchCount = Math.min(selectedMovableEnvelopes.length, ARCHIVE_BULK_MAX);
  const selectedRemindableEnvelopes = selectedEnvelopes.filter(
    (item) => (item.status === 'sent' || item.status === 'in_progress') && canActOnEnvelope(item),
  );
  const allPendingEnvelopes = displayedEnvelopes.filter(
    (item) => item.status === 'sent' || item.status === 'in_progress',
  );
  const batchReminderEnvelopes =
    batchReminderSource === 'selection'
      ? selectedRemindableEnvelopes
      : allPendingEnvelopes;
  const allSelectedStarred = selectedEnvelopes.length > 0 && selectedEnvelopes.every((item) => Boolean(item.starred));

  const resetArchiveFilters = () => {
    setArchiveYear('all');
    setArchiveQuarter('all');
    setArchiveFiling('all');
    setArchiveOrigin('all');
  };

  const handleExportArchiveCsv = () => {
    if (displayedEnvelopes.length === 0) return;
    const csvLocale = locale.startsWith('en') ? 'en' : 'vi';
    const csv = buildArchiveLedgerCsv(displayedEnvelopes, folders, csvLocale);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    triggerBlobDownload(blob, archiveLedgerCsvFilename(getVietnamTodayYmd()));
    toast(t('archiveOrganizer.exportCsvToast', { count: String(displayedEnvelopes.length) }), 'success');
  };

  const effectiveBulkTargetFolderId =
    bulkTargetFolderId === '' ||
    bulkTargetFolderId === '__unfiled__' ||
    folders.some((folder) => folder.id === bulkTargetFolderId)
      ? bulkTargetFolderId
      : '';

  const handleBulkMoveFolder = async () => {
    if (bulkActionPending !== null || selectedMovableEnvelopes.length === 0 || effectiveBulkTargetFolderId === '') return;
    const reqId = (bulkActionReqRef.current += 1);
    const capturedSlug = slug;
    const isBulkCurrent = () =>
      mountedRef.current && bulkActionReqRef.current === reqId && activeSlugRef.current === capturedSlug;
    setBulkActionPending('moveFolder');
    const targetFolderId = effectiveBulkTargetFolderId === '__unfiled__' ? null : effectiveBulkTargetFolderId;
    const batch = selectedMovableEnvelopes.slice(0, ARCHIVE_BULK_MAX);
    let moved = 0;
    let failed = 0;
    const completedIds = new Set<string>();
    let firstError: unknown = null;
    try {
      for (const item of batch) {
        if (!isBulkCurrent()) return;
        try {
          await signApi.setEnvelopeFolder({ envelopeId: item.id, folderId: targetFolderId });
          moved += 1;
          completedIds.add(item.id);
        } catch (error) {
          failed += 1;
          if (firstError === null) firstError = error;
        }
      }
      if (!isBulkCurrent()) return;
      if (moved > 0) {
        await refreshFoldersAndEnvelopes();
      }
      if (!isBulkCurrent()) return;
      if (completedIds.size > 0) {
        setSelectedEnvelopeIds((prev) => {
          const next = new Set(prev);
          for (const id of completedIds) next.delete(id);
          return next;
        });
      }
      if (moved > 0 && failed === 0) {
        toast(t('archiveOrganizer.bulkMoveSuccessToast', { count: String(moved) }), 'success');
      } else if (moved > 0 && failed > 0) {
        toast(
          t('archiveOrganizer.bulkMovePartialToast', {
            moved: String(moved),
            failed: String(failed),
          }),
          'error',
        );
      } else if (failed > 0) {
        toast(
          firstError
            ? errorMessage(firstError)
            : t('archiveOrganizer.bulkMoveFailedToast', { failed: String(failed) }),
          'error',
        );
      }
    } finally {
      if (isBulkCurrent()) setBulkActionPending(null);
    }
  };

  const toggleSelectEnvelope = (envelopeId: string) => {
    setSelectedEnvelopeIds((prev) => {
      const next = new Set(prev);
      if (next.has(envelopeId)) next.delete(envelopeId);
      else next.add(envelopeId);
      return next;
    });
  };

  const handleBulkStar = async (nextStarred: boolean) => {
    if (bulkActionPending !== null || selectedEnvelopes.length === 0) return;
    const reqId = (bulkActionReqRef.current += 1);
    const capturedSlug = slug;
    const isBulkCurrent = () =>
      mountedRef.current && bulkActionReqRef.current === reqId && activeSlugRef.current === capturedSlug;
    setBulkActionPending('star');
    let updated = 0;
    const completedIds = new Set<string>();
    let firstError: unknown = null;
    try {
      for (const item of selectedEnvelopes) {
        if (!isBulkCurrent()) return;
        if (Boolean(item.starred) === nextStarred) {
          completedIds.add(item.id);
          continue;
        }
        try {
          await signApi.setEnvelopeStar({ envelopeId: item.id, starred: nextStarred });
          updated += 1;
          completedIds.add(item.id);
        } catch (error) {
          if (firstError === null) firstError = error;
        }
      }
      if (!isBulkCurrent()) return;
      if (updated > 0) {
        await refreshFoldersAndEnvelopes();
      }
      if (!isBulkCurrent()) return;
      if (completedIds.size > 0) {
        setSelectedEnvelopeIds((prev) => {
          const next = new Set(prev);
          for (const id of completedIds) next.delete(id);
          return next;
        });
      }
      if (updated > 0) {
        toast(
          nextStarred
            ? t('bulkSelection.starredBatchToast', { count: String(updated) })
            : t('bulkSelection.unstarredBatchToast', { count: String(updated) }),
        );
      }
      if (firstError !== null) {
        toast(errorMessage(firstError), 'error');
      }
    } finally {
      if (isBulkCurrent()) setBulkActionPending(null);
    }
  };

  const handleBulkRemind = async () => {
    if (bulkActionPending !== null || selectedRemindableEnvelopes.length === 0) return;
    const reqId = (bulkActionReqRef.current += 1);
    const capturedSlug = slug;
    const isBulkCurrent = () =>
      mountedRef.current && bulkActionReqRef.current === reqId && activeSlugRef.current === capturedSlug;
    setBulkActionPending('remind');
    let reminded = 0;
    const completedIds = new Set<string>();
    let firstError: unknown = null;
    try {
      for (const item of selectedRemindableEnvelopes) {
        if (!isBulkCurrent()) return;
        try {
          const detail = await signApi.getEnvelope(item.id);
          if (!isBulkCurrent()) return;
          const dueSigners = getDueSigners(detail.signers);
          const emailDue = dueSigners.filter((s) => s.deliveryMode === 'email' && Boolean(s.email));
          if (emailDue.length > 0) {
            if (emailDue.length === dueSigners.length) {
              await signApi.remindEnvelope(item.id);
            } else {
              let signerFailed = false;
              for (const signer of emailDue) {
                if (!isBulkCurrent()) return;
                try {
                  await signApi.remindEnvelope(item.id, signer.id);
                } catch (signerErr) {
                  signerFailed = true;
                  if (firstError === null) firstError = signerErr;
                }
              }
              if (signerFailed) continue;
            }
            reminded += 1;
            completedIds.add(item.id);
          } else {
            completedIds.add(item.id);
          }
        } catch (error) {
          if (firstError === null) firstError = error;
        }
      }
      if (!isBulkCurrent()) return;
      if (completedIds.size > 0) {
        setSelectedEnvelopeIds((prev) => {
          const next = new Set(prev);
          for (const id of completedIds) next.delete(id);
          return next;
        });
      }
      if (reminded > 0) {
        toast(t('bulkSelection.remindedBatchToast', { count: String(reminded) }));
      } else if (firstError === null) {
        toast(t('actions.noActiveSignerToast'));
      }
      if (firstError !== null) {
        toast(errorMessage(firstError), 'error');
      }
    } finally {
      if (isBulkCurrent()) setBulkActionPending(null);
    }
  };

  const peek = useListPeekNav({
    items: visibleEnvelopes,
    getId: (item) => item.id,
    containerRef: listContainerRef,
    resetKey: `${slug}:${tab}`,
  });
  const activeEnvelope = peek.activeItem;
  const activeRenewal = activeEnvelope
    ? renewalItems.find((entry) => entry.envelope.id === activeEnvelope.id) ?? null
    : null;

  const peekDetailSupported = typeof signApi.getEnvelope === 'function';
  const peekDetailQuery = useQuery({
    queryKey: ['sign', 'envelope', slug, activeEnvelope?.id ?? 'none'],
    queryFn: () => signApi.getEnvelope(activeEnvelope!.id),
    enabled: Boolean(peek.open && activeEnvelope && peekDetailSupported),
  });

  const peekObligationSupported = typeof signApi.getObligation === 'function';
  const peekObligationQuery = useQuery({
    queryKey: ['sign', 'obligation', slug, activeEnvelope?.id ?? 'none'],
    queryFn: async () => {
      try {
        return await signApi.getObligation(activeEnvelope!.id);
      } catch {
        return null;
      }
    },
    enabled: Boolean(peek.open && activeEnvelope && !activeRenewal && peekObligationSupported),
  });

  const peekAiSupported = typeof signApi.getAiAnalysis === 'function';
  const peekAiQuery = useQuery({
    queryKey: ['sign', 'ai', slug, activeEnvelope?.id ?? 'none'],
    queryFn: async () => {
      try {
        return await signApi.getAiAnalysis(activeEnvelope!.id);
      } catch {
        return null;
      }
    },
    enabled: Boolean(peek.open && activeEnvelope && peekAiSupported),
  });

  const startInPersonMutation = useMutation({
    mutationFn: async ({
      envelopeId,
      envelopeTitle,
      signerId,
      signerName,
      reqId,
    }: {
      envelopeId: string;
      envelopeTitle: string;
      signerId: string;
      signerName: string;
      reqId: number;
    }) => {
      const res = await signApi.startInPersonSigning(envelopeId, signerId);
      return {
        reqId,
        envelopeId,
        envelopeTitle,
        signerId,
        signerName,
        url: buildInPersonSigningUrl(res.token),
        expiresAt: res.expiresAt,
      };
    },
    onSuccess: async (res) => {
      if (inPersonReqRef.current === res.reqId) {
        setInPersonModal({
          envelopeId: res.envelopeId,
          envelopeTitle: res.envelopeTitle,
          signerId: res.signerId,
          signerName: res.signerName,
          session: { url: res.url, expiresAt: res.expiresAt },
        });
        toast(t('inPersonDialog.startedToast'));
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'envelope'] }),
        queryClient.invalidateQueries({ queryKey: ['sign', 'renewals', slug] }),
      ]);
    },
    onError: (err, vars) => {
      if (inPersonReqRef.current !== vars.reqId) return;
      toast(errorMessage(err), 'error');
    },
  });

  const handleStartInPerson = (envelope: SignEnvelopeSummary, signerId: string) => {
    if (!canActOnEnvelope(envelope)) return;
    const signerName = peekDetailQuery.data?.signers.find((s) => s.id === signerId)?.name ?? '';
    inPersonReqRef.current += 1;
    setSharedLinkDialog(null);
    setInPersonModal({
      envelopeId: envelope.id,
      envelopeTitle: envelope.title,
      signerId,
      signerName,
      session: null,
    });
  };

  const peekSigners = peekDetailQuery.data?.signers ?? [];
  const peekDueSigners = getDueSigners(peekSigners);
  const firstDuePeekSigner = peekDueSigners[0] ?? null;
  const activeEnvelopeIsActive = activeEnvelope
    ? activeEnvelope.status === 'sent' || activeEnvelope.status === 'in_progress'
    : false;
  const activeEnvelopeIsSealed = activeEnvelope
    ? activeEnvelope.status === 'completed' && activeEnvelope.sealStatus === 'sealed'
    : false;
  const pendingVerifiableNotices = pendingDocxNotices.filter(
    (n) =>
      n.slug === slug &&
      Boolean(n.userId || n.sessionId) &&
      (!n.userId ||
        n.userId === currentUserId ||
        Boolean(n.sessionId && (currentUserId === null || verifiedNoticeSessions.has(n.sessionId)))),
  );
  const pendingNoticeByEnvelopeId = new Map(pendingVerifiableNotices.map((n) => [n.envelopeId, n] as const));
  const pendingEnvelopeIds = new Set(pendingNoticeByEnvelopeId.keys());

  const syncPendingNoticeAction = (action: PendingDocxNoticeAction) => {
    switch (action.kind) {
      case 'upsert':
        upsertPendingDocxListNotice(action.notice);
        break;
      case 'remove':
        removePendingDocxListNotice(action.envelopeId);
        break;
      case 'clear_scope':
        clearPendingDocxListNotices({
          envelopeId: action.envelopeId,
          ...(action.sessionId ? { sessionId: action.sessionId } : {}),
          ...(action.userId ? { userId: action.userId } : {}),
        });
        break;
      case 'clear_all':
        clearPendingDocxListNotices();
        break;
    }
    if (mountedRef.current) {
      setPendingDocxNotices((prev) => applyPendingDocxNoticeUpdate(prev, action));
    }
  };

  const triggerOpenPendingNotice = (noticeSnapshot: CreatedDocxListNotice) => {
    const reqId = (docxNoticeReqRef.current += 1);
    let clearedByMismatch = false;
    void openCreatedDocxNoticeEnvelope({
      notice: noticeSnapshot,
      currentUserId,
      resolveCurrentSessionId: readCurrentSessionIdStrict,
      resolveUserScope: () => resolveScopeForSlug(noticeSnapshot.slug, noticeSnapshot.sessionId),
      isCurrentContext: () => isSameActiveOrgContext(noticeSnapshot.slug, reqId),
      setCreatedDocxNotice: (next) => {
        if (next === null) {
          clearedByMismatch = true;
          syncPendingNoticeAction({ kind: 'remove', envelopeId: noticeSnapshot.envelopeId });
        }
      },
      navigateToEnvelope: (navSlug, navId) =>
        navigate({ to: '/$slug/sign/envelopes/$id', params: { slug: navSlug, id: navId } }),
    })
      .then((opened) => {
        if (!opened && !clearedByMismatch && isSameActiveOrgContext(noticeSnapshot.slug, reqId)) {
          toast(t('docxWarningOpenPending'), 'error');
        }
      })
      .catch(() => {
        if (isSameActiveOrgContext(noticeSnapshot.slug, reqId)) {
          toast(t('docxWarningOpenPending'), 'error');
        }
      });
  };

  const dismissCreatedNotice = (noticeSnapshot: CreatedDocxListNotice) => {
    docxNoticeReqRef.current += 1;
    clearCreatedDocxWarnings(noticeSnapshot.envelopeId, {
      org: noticeSnapshot.orgId,
      userId: noticeSnapshot.userId ?? currentUserId,
    });
    syncPendingNoticeAction({ kind: 'remove', envelopeId: noticeSnapshot.envelopeId });
  };

  const renderEnvelopeTitleControl = (item: Pick<SignEnvelopeSummary, 'id' | 'title'>) => {
    const pendingNotice = pendingNoticeByEnvelopeId.get(item.id);
    if (pendingNotice) {
      return (
        <button
          type="button"
          onClick={() => triggerOpenPendingNotice(pendingNotice)}
          className="inline-flex max-md:min-h-11 items-center text-left font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {item.title}
        </button>
      );
    }
    return (
      <Link
        to="/$slug/sign/envelopes/$id"
        params={{ slug, id: item.id }}
        className="inline-flex max-md:min-h-11 items-center font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        {item.title}
      </Link>
    );
  };

  const renderEnvelopeOpenControl = (
    envelopeId: string,
    variant: 'default' | 'secondary',
    testId?: string,
  ) => {
    const pendingNotice = pendingNoticeByEnvelopeId.get(envelopeId);
    if (pendingNotice) {
      return (
        <Button
          type="button"
          size="sm"
          variant={variant}
          onClick={() => triggerOpenPendingNotice(pendingNotice)}
          data-testid={testId}
        >
          {t('actions.open')}
        </Button>
      );
    }
    return (
      <Link
        to="/$slug/sign/envelopes/$id"
        params={{ slug, id: envelopeId }}
        className={buttonVariants({ size: 'sm', variant })}
        data-testid={testId}
      >
        {t('actions.open')}
      </Link>
    );
  };

  return (
    <PageCanvas>
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="sign-dashboard-live-region"
      >
        {liveAnnouncement}
      </div>
      <PageHeader
        breadcrumb={t('title')}
        title={greetingTitle}
        inlineSubtitle={dashboardSummary}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 min-w-11 px-2.5 font-mono"
              aria-label={t('navShortcuts.openButtonAria')}
              onClick={() => setShortcutsOpen(true)}
              data-testid="sign-shortcuts-trigger-btn"
            >
              ?
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                ref={toolsMenuTriggerRef}
                className={cn(buttonVariants({ variant: 'outline' }), 'gap-1.5')}
                data-testid="sign-tools-menu-btn"
              >
                <span>{t('toolsMenu.button')}</span>
                <NavIcon name="expand" className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-56">
                <DropdownMenuItem
                  onClick={() => {
                    fieldResponsesTriggerRef.current = toolsMenuTriggerRef.current;
                    setFieldResponsesOpen(true);
                  }}
                  data-testid="sign-open-field-responses-btn"
                >
                  {t('fieldResponses.openButton')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setAnalyticsOpen(true)}
                  data-testid="sign-open-analytics-btn"
                >
                  {t('analytics.openButton')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => setDossierOpen(true)}
                  data-testid="sign-open-audit-dossier-btn"
                >
                  {t('dossier.openButton')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setTeamDigestOpen(true)}
                  data-testid="sign-open-team-digest-btn"
                >
                  {t('teamDigest.openButton')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setPolicyTrackerOpen(true)}
                  data-testid="sign-open-policy-tracker-btn"
                >
                  {t('policyTracker.openButton')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setMonthlyRegisterOpen(true)}
                  data-testid="sign-open-monthly-register-btn"
                >
                  {t('monthlyRegister.openButton')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={allPendingEnvelopes.length === 0}
                  onClick={() => {
                    setBatchReminderSource('all');
                    setBatchReminderOpen(true);
                  }}
                  data-testid="sign-open-batch-reminder-btn"
                >
                  {t('batchReminder.openButton')}
                </DropdownMenuItem>
                {canWriteSign ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onClick={() => {
                        setDrafterInitialKind(undefined);
                        setDrafterOpen(true);
                      }}
                      data-testid="sign-open-drafter-btn"
                    >
                      {t('drafter.openButton')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setDiffOpen(true)}
                      data-testid="sign-open-version-diff-btn"
                    >
                      {t('diff.openButton')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setBulkArchiveOpen(true)}
                      data-testid="sign-open-bulk-archive-btn"
                    >
                      {locale.startsWith('en')
                        ? 'Bulk archive signed PDFs (up to 20)'
                        : 'Lưu hàng loạt PDF đã ký (tối đa 20)'}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => setKioskQueueState({ envelopes: items, skipSetup: false })}
                      data-testid="sign-open-kiosk-queue-btn"
                    >
                      {t('kioskQueue.toolsMenuItem')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            {canWriteSign ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => setArchiveExternalOpen(true)}
                  data-testid="sign-archive-external-btn"
                >
                  {t('externalArchive.openButton')}
                </Button>
                <div className="inline-flex items-stretch" data-testid="sign-split-create-cta">
                  <Button
                    type="button"
                    className="rounded-r-none"
                    onClick={() => {
                      setCreateInitialSelfSign(false);
                      setDroppedFile(null);
                      setCreateOpen(true);
                    }}
                    data-testid="sign-new-envelope-btn"
                  >
                    {t('createButton')}
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      aria-label={t('dashboardV2.createMenuLabel')}
                      className={cn(
                        buttonVariants({ variant: 'default' }),
                        'rounded-l-none border-l border-primary-foreground/20 px-2.5 max-md:min-w-11',
                      )}
                      data-testid="sign-create-menu-btn"
                    >
                      <NavIcon name="expand" className="size-4" aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-auto min-w-56">
                      <DropdownMenuItem
                        onClick={() => {
                          setCreateInitialSelfSign(true);
                          setDroppedFile(null);
                          setCreateOpen(true);
                        }}
                        data-testid="sign-create-self-sign-item"
                      >
                        {t('dashboardV2.createSelfSign')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          setDrafterInitialKind(undefined);
                          setDrafterOpen(true);
                        }}
                        data-testid="sign-create-from-templates-item"
                      >
                        {t('dashboardV2.createFromTemplates')}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setOnboardingPacketOpen(true)}
                        data-testid="sign-create-onboarding-packet-item"
                      >
                        {t('dashboardV2.createOnboardingPacket')}
                      </DropdownMenuItem>
                      {slug ? (
                        <DropdownMenuItem
                          onClick={() => {
                            void navigate({ to: '/$slug/sign/bulk', params: { slug } });
                          }}
                          data-testid="sign-create-bulk-send-item"
                        >
                          {t('dashboardV2.createBulkSend')}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onClick={() => setArchiveExternalOpen(true)}
                        data-testid="sign-create-archive-external-item"
                      >
                        {t('dashboardV2.createArchiveExternal')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </>
            ) : null}
          </div>
        }
      />

      {canWriteSign ? (
        <div
          role="region"
          aria-label={t('quickDropzone.title')}
          onDragOver={handleQuickDropzoneDragOver}
          onDragLeave={handleQuickDropzoneDragLeave}
          onDrop={handleQuickDropzoneDrop}
          className={cn(
            'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-4 py-3 transition-colors',
            isDragOver ? 'border-primary bg-primary/5' : 'border-border bg-card/50',
          )}
          data-testid="sign-quick-dropzone"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4"
                aria-hidden="true"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" x2="12" y1="3" y2="15" />
              </svg>
            </span>
            <div className="min-w-0 flex-1" id="sign-quick-dropzone-prompt">
              <p className="text-sm font-medium text-foreground sm:truncate">
                {t('quickDropzone.title')}
              </p>
              <p className="text-xs text-muted-foreground">{t('quickDropzone.hint')}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-describedby="sign-quick-dropzone-prompt"
            onClick={() => {
              setDroppedFile(null);
              setCreateOpen(true);
            }}
            data-testid="sign-quick-dropzone-upload-btn"
          >
            {t('quickDropzone.uploadButton')}
          </Button>
        </div>
      ) : null}

      <section aria-label={t('dashboardV2.overviewHeading')} className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium text-muted-foreground">{t('dashboardV2.overviewHeading')}</p>
          {canAskVy ? (
            <AiActionButton
              aiModule="sign"
              size="sm"
              variant="outline"
              className="min-h-11 shrink-0"
              loading={pulseBriefMutation.isPending}
              data-testid="sign-overview-ask-vy-btn"
              onClick={() => {
                setPulseBriefOpen(true);
                setLiveAnnouncement(t('dashboardV2.announceVyBriefOpened', { name: gmName }));
                if (!pulseBriefMutation.isPending) {
                  pulseBriefMutation.mutate({
                    capturedSlug: slug,
                    windowDays: pulseWindowDays,
                    language: locale === 'en' ? 'en' : 'vi',
                  });
                }
              }}
            >
              {t('dashboardV2.askVyButton', { name: gmName })}
            </AiActionButton>
          ) : null}
        </div>
        <StatStrip
          columns={4}
          className="gap-3 sm:grid-cols-3 lg:grid-cols-6"
          data-testid="sign-overview-stats"
        >
          {overviewStatCards.map((card) => {
            const isActive =
              !stuckOnly &&
              (card.key === 'scheduled'
                ? tab === 'actionNeeded' && scheduledOnly
                : card.key === 'expiringSoon'
                  ? tab === 'actionNeeded' && expiringSoonOnly
                  : card.key === 'actionNeeded'
                    ? tab === 'actionNeeded' && !scheduledOnly && !expiringSoonOnly
                    : tab === card.tab);
            return (
              <StatCard
                key={card.key}
                density="compact"
                className="min-h-11"
                label={card.label}
                value={card.count}
                active={isActive}
                onClick={() => {
                  setStuckOnly(false);
                  setQuickView('all');
                  setSmartView('all');
                  if (card.key === 'scheduled') {
                    const nextScheduled = !(tab === 'actionNeeded' && scheduledOnly);
                    setExpiringSoonOnly(false);
                    setScheduledOnly(nextScheduled);
                    setTab(nextScheduled ? 'actionNeeded' : 'all');
                    setLiveAnnouncement(
                      nextScheduled
                        ? t('dashboardV2.announceStatusSelected', { label: card.label })
                        : t('dashboardV2.announceFiltersCleared'),
                    );
                  } else if (card.key === 'expiringSoon') {
                    const nextExpiring = !(tab === 'actionNeeded' && expiringSoonOnly);
                    setScheduledOnly(false);
                    setExpiringSoonOnly(nextExpiring);
                    setTab(nextExpiring ? 'actionNeeded' : 'all');
                    setLiveAnnouncement(
                      nextExpiring
                        ? t('dashboardV2.announceStatusSelected', { label: card.label })
                        : t('dashboardV2.announceFiltersCleared'),
                    );
                  } else {
                    const next = isActive ? 'all' : card.tab;
                    setScheduledOnly(false);
                    setExpiringSoonOnly(false);
                    setTab(next);
                    setLiveAnnouncement(
                      next === 'all'
                        ? t('dashboardV2.announceFiltersCleared')
                        : t('dashboardV2.announceStatusSelected', { label: card.label }),
                    );
                  }
                }}
                data-testid={`sign-stat-${card.key}`}
              />
            );
          })}
        </StatStrip>
      </section>

      <SignConversionPulseStrip
        pulse={pulseQuery.data}
        windowDays={pulseWindowDays}
        onWindowChange={(nextDays) => setPulseWindowDays(nextDays)}
        stuckOnly={stuckOnly}
        onToggleStuckOnly={() => {
          setStuckOnly((prev) => {
            const next = !prev;
            if (next) {
              setQuickView('all');
              setSmartView('all');
              if (tab === 'renewals') setTab('all');
            }
            return next;
          });
        }}
        briefOpen={pulseBriefOpen}
        onToggleBriefOpen={() => setPulseBriefOpen((prev) => !prev)}
        canAskVy={canAskVy}
        canCopyZalo={canWriteSign}
        vyBrief={pulseVyBrief}
        vyBriefPending={pulseBriefMutation.isPending}
        onRequestVyBrief={() => {
          pulseBriefMutation.mutate({
            capturedSlug: slug,
            windowDays: pulseWindowDays,
            language: locale === 'en' ? 'en' : 'vi',
          });
        }}
        onCopyZaloNudge={(deal: SignPulseStuckDeal) => {
          const matched = (allEnvelopesQuery.data?.items ?? []).find((e) => e.id === deal.envelopeId);
          void handleCopyZaloReminder(
            matched ?? {
              id: deal.envelopeId,
              title: deal.title,
              sourceKind: deal.sourceKind,
              expiresAt: deal.expiresAt,
              createdBy: currentUserId ?? '',
            },
          );
        }}
        pendingZaloEnvelopeId={pendingRowAction?.kind === 'zaloRemind' ? pendingRowAction.id : null}
      />

      <SignMonthlyValueStrip
        monthlyValue={renewalsQuery.data?.monthlyValue}
        renewals={renewalItems}
        deposits={depositItems}
        envelopes={allEnvelopesQuery.data?.items}
      />

      <OnboardingPacketProgressStrip
        envelopes={allEnvelopesQuery.data?.items ?? items}
        slug={slug}
        canAskVy={canAskVy}
        onOpenDrawer={canWriteSign ? () => setOnboardingPacketOpen(true) : undefined}
      />

      <SignFoldersBar
        folders={folders}
        activeFolderId={activeFolderId}
        canWrite={canWriteSign}
        onSelectFolder={(nextFolderId) => {
          setActiveFolderId(nextFolderId);
          if (nextFolderId && tab === 'renewals') setTab('all');
        }}
        onFoldersChanged={refreshFoldersAndEnvelopes}
        onOpenArchiveOrganizer={canWriteSign ? () => setArchiveOrganizerOpen(true) : undefined}
      />

      <ContractVaultBar
        key={slug}
        slug={slug}
        canAskVy={canAskVy}
        pendingEnvelopeIds={pendingEnvelopeIds}
        starredOnly={starredOnly}
        onToggleStarred={() => {
          setStarredOnly((prev) => {
            const next = !prev;
            if (next && tab === 'renewals') setTab('all');
            return next;
          });
        }}
        onOpenPendingEnvelope={(envelopeId) => {
          const targetNotice = pendingNoticeByEnvelopeId.get(envelopeId);
          if (targetNotice) triggerOpenPendingNotice(targetNotice);
        }}
      />

      {(() => {
        const verifyPendingIds: string[] = [];
        const visibleTitleTotals = new Map<string, number>();
        for (const notice of pendingVerifiableNotices) {
          const verifiedSession =
            notice.sessionId && verifiedNoticeSessions.has(notice.sessionId) ? notice.sessionId : null;
          if (isCreatedDocxListNoticeVisible(notice, slug, currentUserId, verifiedSession)) {
            const titleKey = notice.envelopeTitle ?? '';
            visibleTitleTotals.set(titleKey, (visibleTitleTotals.get(titleKey) ?? 0) + 1);
            continue;
          }
          const sessionStillPending =
            Boolean(notice.sessionId) && !verifiedNoticeSessions.has(notice.sessionId as string);
          const userStillPending =
            Boolean(notice.userId) &&
            Boolean(notice.sessionId) &&
            (currentUserId === null || verifiedNoticeSessions.has(notice.sessionId as string));
          if (
            (sessionStillPending || userStillPending) &&
            (!notice.userId ||
              currentUserId === null ||
              notice.userId === currentUserId ||
              Boolean(notice.sessionId && verifiedNoticeSessions.has(notice.sessionId)))
          ) {
            verifyPendingIds.push(notice.envelopeId);
          }
        }
        const visibleTitleSeen = new Map<string, number>();
        const verifyPendingIndexById = new Map(verifyPendingIds.map((envId, idx) => [envId, idx] as const));
        return pendingVerifiableNotices.map((notice) => {
          const verifiedSession =
            notice.sessionId && verifiedNoticeSessions.has(notice.sessionId) ? notice.sessionId : null;
          if (isCreatedDocxListNoticeVisible(notice, slug, currentUserId, verifiedSession)) {
            const titleKey = notice.envelopeTitle ?? '';
            const totalSameTitle = visibleTitleTotals.get(titleKey) ?? 0;
            const seenCount = (visibleTitleSeen.get(titleKey) ?? 0) + 1;
            visibleTitleSeen.set(titleKey, seenCount);
            const labelSuffix = totalSameTitle > 1 ? ` (${seenCount}/${totalSameTitle})` : '';
            const openLabel = notice.envelopeTitle
              ? `${t('templates.openEnvelopeButton')}: ${notice.envelopeTitle}${labelSuffix}`
              : labelSuffix
                ? `${t('templates.openEnvelopeButton')}${labelSuffix}`
                : undefined;
            return (
              <DocxWarningsAlert
                key={notice.envelopeId}
                title={notice.envelopeTitle}
                labelSuffix={labelSuffix}
                warnings={notice.warnings}
                action={
                  notice.slug ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      aria-label={openLabel}
                      data-testid="sign-docx-warning-open-envelope"
                      onClick={() => triggerOpenPendingNotice(notice)}
                    >
                      {t('templates.openEnvelopeButton')}
                    </Button>
                  ) : undefined
                }
                onDismiss={() => dismissCreatedNotice(notice)}
              />
            );
          }
          const pendingIdx = verifyPendingIndexById.get(notice.envelopeId);
          if (pendingIdx !== undefined) {
            const ordinalSuffix =
              verifyPendingIds.length > 1 ? ` (${pendingIdx + 1}/${verifyPendingIds.length})` : '';
            return (
              <Alert key={notice.envelopeId} data-testid="sign-docx-warning-verify-pending">
                <AlertDescription className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm text-foreground">{t('docxWarningOpenPending')}</p>
                    <button
                      type="button"
                      onClick={() => dismissCreatedNotice(notice)}
                      aria-label={`${common('close')}${ordinalSuffix}`}
                      className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-base text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span aria-hidden="true">×</span>
                    </button>
                  </div>
                  {notice.slug ? (
                    <div className="pt-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        aria-label={ordinalSuffix ? `${t('templates.openEnvelopeButton')}${ordinalSuffix}` : undefined}
                        data-testid="sign-docx-warning-open-envelope"
                        onClick={() => triggerOpenPendingNotice(notice)}
                      >
                        {t('templates.openEnvelopeButton')}
                      </Button>
                    </div>
                  ) : null}
                </AlertDescription>
              </Alert>
            );
          }
          return null;
        });
      })()}

      <div className="overflow-clip rounded-xl border border-border bg-card">
        <FilterBar
          variant="embedded"
          data-testid="sign-envelopes-filter-bar"
          filters={
            <Tabs
              value={tab}
              onValueChange={(next) => {
                const nextTab = next as EnvelopeFilterTab;
                setScheduledOnly(false);
                setExpiringSoonOnly(false);
                setQuickView('all');
                if (nextTab === 'renewals' || nextTab === 'counterparties' || nextTab === 'receivables') {
                  setSmartView('all');
                }
                setTab(nextTab);
              }}
            >
              <TabsList className="flex max-w-full flex-wrap items-center gap-0.5 group-data-horizontal/tabs:h-auto">
                <TabsTrigger value="all" className="min-h-11">
                  {t('tabs.all')}
                </TabsTrigger>
                <TabsTrigger value="actionNeeded" className="min-h-11">
                  {t('tabs.actionNeeded')}
                </TabsTrigger>
                <TabsTrigger value="approvals" className="min-h-11" data-testid="sign-tab-approvals">
                  {t('tabs.approvals')}
                </TabsTrigger>
                <TabsTrigger value="waiting" className="min-h-11">
                  {t('tabs.waiting')}
                </TabsTrigger>
                <TabsTrigger value="drafts" className="min-h-11" data-testid="sign-tab-drafts">
                  {t('dashboardV2.tabDrafts')}
                </TabsTrigger>
                <TabsTrigger value="completed" className="min-h-11">
                  {t('tabs.completed')}
                </TabsTrigger>
                <TabsTrigger value="closed" className="min-h-11">
                  {t('tabs.closed')}
                </TabsTrigger>
                <span
                  aria-hidden="true"
                  className="mx-1 hidden h-5 w-px bg-border sm:inline-block"
                />
                <span
                  role="presentation"
                  aria-hidden="true"
                  data-testid="sign-analytical-tabs-label"
                  className="px-1.5 text-xs font-medium text-muted-foreground"
                >
                  {t('dashboardV2.analyticalViewsLabel')}
                </span>
                <TabsTrigger value="renewals" className="min-h-11" data-testid="sign-tab-renewals">
                  {t('tabs.renewals')}
                </TabsTrigger>
                <TabsTrigger value="counterparties" className="min-h-11" data-testid="sign-tab-counterparties">
                  {t('tabs.counterparties')}
                </TabsTrigger>
                <TabsTrigger value="receivables" className="min-h-11" data-testid="sign-tab-receivables">
                  {t('tabs.receivables')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          }
          hasActiveFilters={
            tab !== 'all' ||
            Boolean(activeFolderId) ||
            starredOnly ||
            stuckOnly ||
            scheduledOnly ||
            expiringSoonOnly ||
            quickView !== 'all' ||
            smartView !== 'all' ||
            hasSearchQuery ||
            (isCompletedTab && hasArchiveFilter)
          }
          onClearAll={() => {
            setTab('all');
            setActiveFolderId(null);
            setStarredOnly(false);
            setStuckOnly(false);
            setScheduledOnly(false);
            setExpiringSoonOnly(false);
            setQuickView('all');
            setSmartView('all');
            setSearchQuery('');
            resetArchiveFilters();
            setLiveAnnouncement(t('dashboardV2.announceFiltersCleared'));
          }}
          clearLabel={t('filters.clearAll')}
        />

      {!isRenewalsTab && !isCounterpartiesTab && !isReceivablesTab && !(isWaitingTab && waitingView === 'signers') ? (
        <div
          role="group"
          aria-label={t('quickViews.groupLabel')}
          data-testid="sign-quick-views-bar"
          className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-4 py-2.5"
        >
          {(
            [
              { key: 'all', label: t('quickViews.all') },
              { key: 'awaiting', label: t('quickViews.awaiting') },
              { key: 'stalled', label: t('quickViews.stalled') },
              { key: 'change_requested', label: t('quickViews.changeRequested') },
              ...(renewalsSupported
                ? [{ key: 'deposit_pending', label: t('quickViews.depositPending') } as const]
                : []),
              { key: 'expiring', label: t('quickViews.expiring') },
            ] as ReadonlyArray<{ key: EnvelopeQuickView; label: string }>
          ).map((chip) => {
            const isActive = quickView === chip.key;
            const depositCountUnavailable =
              chip.key === 'deposit_pending' &&
              !renewalsQuery.data &&
              (renewalsQuery.isLoading || renewalsQuery.isError);
            const countDisplay = depositCountUnavailable ? '-' : String(quickViewCounts[chip.key]);
            return (
              <Button
                key={chip.key}
                type="button"
                size="sm"
                variant={isActive ? 'secondary' : 'ghost'}
                aria-pressed={isActive}
                data-testid={`sign-quick-view-${chip.key}`}
                className={cn(
                  'min-h-11 gap-1.5 rounded-full px-3',
                  isActive
                    ? 'border border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                    : 'border border-border/70 bg-background text-foreground hover:bg-muted',
                )}
                onClick={() => {
                  const nextView: EnvelopeQuickView = isActive && chip.key !== 'all' ? 'all' : chip.key;
                  setQuickView(nextView);
                  setLiveAnnouncement(
                    nextView === 'all'
                      ? t('dashboardV2.announceFiltersCleared')
                      : t('dashboardV2.announceStatusSelected', { label: chip.label }),
                  );
                }}
              >
                <span>{chip.label}</span>
                <span
                  data-testid={`sign-quick-view-count-${chip.key}`}
                  className={cn(
                    'rounded-full px-1.5 py-0.5 text-xs font-medium tabular-nums',
                    isActive ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
                  )}
                >
                  {countDisplay}
                </span>
              </Button>
            );
          })}
          {quickView !== 'all' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="sign-quick-view-clear"
              className="min-h-11 px-2.5 text-muted-foreground hover:text-foreground"
              onClick={() => {
                setQuickView('all');
                setLiveAnnouncement(t('dashboardV2.announceFiltersCleared'));
              }}
            >
              {t('quickViews.clear')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {!isRenewalsTab && !isCounterpartiesTab && !isReceivablesTab && !(isWaitingTab && waitingView === 'signers') ? (
        <>
          <EnvelopeSmartViewsBar
            activeView={smartView}
            counts={smartViewCounts}
            countsUnavailable={
              quickView === 'deposit_pending' &&
              !renewalsQuery.data &&
              (renewalsQuery.isLoading || renewalsQuery.isError)
            }
            onSelectView={(nextView, label) => {
              setSmartView(nextView);
              setLiveAnnouncement(
                nextView === 'all'
                  ? t('dashboardV2.announceFiltersCleared')
                  : t('dashboardV2.announceStatusSelected', { label }),
              );
            }}
          />
          <EnvelopeMstSearchBar
            query={searchQuery}
            onQueryChange={setSearchQuery}
            matchCount={smartView === 'pending_post_seal' ? filteredPendingPostSealItems.length : displayedEnvelopes.length}
            totalCount={smartView === 'pending_post_seal' ? pendingPostSealItems.length : smartViewFiltered.length}
            onClear={() => {
              setSearchQuery('');
              setLiveAnnouncement(t('dashboardV2.announceFiltersCleared'));
            }}
          />
        </>
      ) : null}

      <div ref={listContainerRef} className="p-4">
        {isRenewalsTab ? (
          <SignRenewalRadarSection
            key={slug}
            slug={slug}
            isLoading={renewalsQuery.isLoading}
            isError={renewalsQuery.isError}
            errorText={renewalsQuery.isError ? errorMessage(renewalsQuery.error) : undefined}
            renewalItems={renewalItems}
            depositItems={depositItems}
            pendingProposals={pendingProposalItems}
            pendingProposalsTotalCount={pendingProposalsTotalCount}
            onOpenEnvelope={(envelopeId) => {
              if (slug) {
                void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
            summary={radarSummary}
            radarFilter={radarFilter}
            onFilterChange={setRadarFilter}
            vyBrief={vyBrief}
            vyBriefPending={renewalBriefMutation.isPending}
            canAskVy={canAskVy}
            canWriteSign={canWriteSign}
            onRequestVyBrief={() =>
              renewalBriefMutation.mutate({
                capturedSlug: slug,
                language: locale === 'en' ? 'en' : 'vi',
              })
            }
            selectedPeekId={peek.selectedId}
            onPeekRowClick={(id, event) => peek.onRowClick(id, event)}
            onOpenPeek={(id) => peek.openPeek(id)}
            canCreateFollowupFor={canCreateFollowupFor}
            onOpenFollowup={(entry) => setFollowupTarget(buildRenewalFollowupTarget(entry))}
            onOpenAddendum={(entry) => setRenewalAddendumEntry(entry)}
            onDownloadSealed={(item) => void handleDownloadSealed(item)}
            pendingRowAction={pendingRowAction}
            renderEnvelopeTitleControl={renderEnvelopeTitleControl}
            onCopyDepositReminder={(dep) => void handleCopyDepositReminder(dep)}
          />
        ) : isCounterpartiesTab ? (
          <SignCounterpartyLineagePanel
            slug={slug}
            canCreateFollowupFor={canCreateFollowupFor}
            onOpenEnvelope={(envelopeId) => {
              if (slug) {
                void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
            onCreateFollowup={(target) => setFollowupTarget(target)}
            onCompareVersions={(pair) => {
              setDiffInitialPair(pair);
              setDiffOpen(true);
            }}
          />
        ) : isReceivablesTab ? (
          <Suspense fallback={<TableSkeleton columns={5} rows={4} />}>
            <SignReceivablesPanel
              slug={slug}
              canWriteSign={canWriteSign}
              canCreateFollowupFor={canCreateFollowupFor}
              onOpenRenewalFollowup={(entry) => setFollowupTarget(buildRenewalFollowupTarget(entry))}
              onOpenRenewalAddendum={(entry) => setRenewalAddendumEntry(entry)}
            />
          </Suspense>
        ) : (
        <>
          {isWaitingTab ? (
            <WaitingViewToggle
              value={waitingView}
              onChange={(next) => {
                if (next === 'signers') {
                  setQuickView('all');
                  setSmartView('all');
                }
                setWaitingView(next);
              }}
            />
          ) : null}
          {isWaitingTab && waitingView === 'signers' ? (
            <SignSignerProgressPanel slug={slug} canWriteSign={canWriteSign} />
          ) : (
          <>
          {isCompletedTab ? (
            <div
              className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
              data-testid="sign-archive-filter-strip"
            >
              <NativeSelect
                size="sm"
                aria-label={t('archiveOrganizer.filterYearLabel')}
                value={effectiveArchiveYear === 'all' ? 'all' : String(effectiveArchiveYear)}
                onChange={(event) => {
                  const val = event.target.value;
                  if (val === 'all') {
                    setArchiveYear('all');
                    return;
                  }
                  const parsed = Number.parseInt(val, 10);
                  setArchiveYear(Number.isFinite(parsed) ? parsed : 'all');
                }}
                data-testid="sign-archive-filter-year"
              >
                <NativeSelectOption value="all">{t('archiveOrganizer.filterYearAll')}</NativeSelectOption>
                {archiveYears.map((year) => (
                  <NativeSelectOption key={year} value={String(year)}>
                    {year}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <NativeSelect
                size="sm"
                aria-label={t('archiveOrganizer.filterQuarterLabel')}
                value={archiveQuarter}
                onChange={(event) => setArchiveQuarter(event.target.value as ArchiveQuarterFilter)}
                data-testid="sign-archive-filter-quarter"
              >
                <NativeSelectOption value="all">{t('archiveOrganizer.filterQuarterAll')}</NativeSelectOption>
                <NativeSelectOption value="Q1">Q1</NativeSelectOption>
                <NativeSelectOption value="Q2">Q2</NativeSelectOption>
                <NativeSelectOption value="Q3">Q3</NativeSelectOption>
                <NativeSelectOption value="Q4">Q4</NativeSelectOption>
              </NativeSelect>
              <NativeSelect
                size="sm"
                aria-label={t('archiveOrganizer.filterFilingLabel')}
                value={archiveFiling}
                onChange={(event) => setArchiveFiling(event.target.value as ArchiveFilingFilter)}
                data-testid="sign-archive-filter-filing"
              >
                <NativeSelectOption value="all">{t('archiveOrganizer.filterFilingAll')}</NativeSelectOption>
                <NativeSelectOption value="filed">{t('archiveOrganizer.filterFilingFiled')}</NativeSelectOption>
                <NativeSelectOption value="unfiled">{t('archiveOrganizer.filterFilingUnfiled')}</NativeSelectOption>
              </NativeSelect>
              <NativeSelect
                size="sm"
                aria-label={t('archiveOrganizer.filterOriginLabel')}
                value={archiveOrigin}
                onChange={(event) => setArchiveOrigin(event.target.value as ArchiveOriginFilter)}
                data-testid="sign-archive-filter-origin"
              >
                <NativeSelectOption value="all">{t('archiveOrganizer.filterOriginAll')}</NativeSelectOption>
                <NativeSelectOption value="crm">{t('archiveOrganizer.filterOriginCrm')}</NativeSelectOption>
                <NativeSelectOption value="paper">{t('archiveOrganizer.filterOriginPaper')}</NativeSelectOption>
                <NativeSelectOption value="standalone">
                  {t('archiveOrganizer.filterOriginStandalone')}
                </NativeSelectOption>
              </NativeSelect>
              {hasArchiveFilter ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={resetArchiveFilters}
                  data-testid="sign-archive-filter-reset-btn"
                >
                  {t('archiveOrganizer.clearArchiveFilters')}
                </Button>
              ) : null}
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={(e) => {
                    fieldResponsesTriggerRef.current = e.currentTarget;
                    setFieldResponsesOpen(true);
                  }}
                  data-testid="sign-completed-field-responses-btn"
                >
                  {t('fieldResponses.openButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={displayedEnvelopes.length === 0}
                  onClick={handleExportArchiveCsv}
                  data-testid="sign-archive-export-csv-btn"
                >
                  {t('archiveOrganizer.exportCsvButton')}
                </Button>
              </div>
            </div>
          ) : null}
          {tab === 'closed' ? (
            <Suspense fallback={null}>
              <SignClosedRecoveryPanel
                slug={slug}
                canWriteSign={canWriteSign}
                canAskVy={canAskVy}
                onDuplicate={(item) => void handleDuplicateEnvelope(item)}
                pendingDuplicateId={pendingRowAction?.kind === 'duplicate' ? pendingRowAction.id : null}
              />
            </Suspense>
          ) : null}
          {tab === 'actionNeeded' ? (
            <Suspense fallback={null}>
              <SignScheduledQueuePanel
                key={slug}
                slug={slug}
                canWriteSign={canWriteSign}
                canAskVy={canAskVy}
                canManageEnvelope={(createdBy) => canManageEnvelope({ createdBy: createdBy ?? '' })}
              />
              <SignExpiringLinksPanel
                slug={slug}
                canWriteSign={canWriteSign}
                canAskVy={canAskVy}
                canManageEnvelope={(createdBy) => canManageEnvelope({ createdBy: createdBy ?? '' })}
              />
            </Suspense>
          ) : null}
          {smartView === 'pending_post_seal' ? (
            <div className="space-y-4" data-testid="sign-pending-post-seal-queue">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                    {t('postSealApprovalDrawer.queueHeading', {
                      count: String(filteredPendingPostSealItems.length),
                    })}
                  </h2>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('postSealApprovalDrawer.queueSubtitle')}
                  </p>
                </div>
              </div>
              {pendingPostSealQuery.isLoading ? (
                <TableSkeleton columns={5} rows={4} />
              ) : pendingPostSealQuery.isError ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
                  <ErrorText>{errorMessage(pendingPostSealQuery.error)}</ErrorText>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => void pendingPostSealQuery.refetch()}
                  >
                    {t('postSealApprovalDrawer.queueRetryButton')}
                  </Button>
                </div>
              ) : filteredPendingPostSealItems.length === 0 ? (
                hasSearchQuery && pendingPostSealItems.length > 0 ? (
                  <EnvelopeMstSearchEmptyCard
                    query={searchQuery}
                    onReset={() => {
                      setSearchQuery('');
                      setLiveAnnouncement(t('dashboardV2.announceFiltersCleared'));
                    }}
                  />
                ) : (
                  <Empty
                    title={t('postSealApprovalDrawer.queueEmptyTitle')}
                    hint={t('postSealApprovalDrawer.queueEmptyHint')}
                  />
                )
              ) : (
                <DataTable
                  stacked
                  head={[
                    t('postSealApprovalDrawer.queueColContract'),
                    t('postSealApprovalDrawer.queueColDirection'),
                    t('postSealApprovalDrawer.queueColSealedAt'),
                    t('postSealApprovalDrawer.queueColStatus'),
                    t('postSealApprovalDrawer.queueColActions'),
                  ]}
                >
                  {filteredPendingPostSealItems.map((entry) => {
                    const hasPartialProgress = Boolean(
                      entry.state.salesInvoiceDraftId ||
                        entry.state.expenseBillRefId ||
                        entry.state.projectId ||
                        entry.state.crmSyncedAt,
                    );
                    return (
                      <TableRow
                        key={entry.envelopeId}
                        data-testid={`sign-pending-post-seal-row-${entry.envelopeId}`}
                        onClick={() => setPostSealApprovalItem(entry)}
                        className="cursor-pointer hover:bg-muted/40"
                      >
                        <TableCell data-label={t('postSealApprovalDrawer.queueColContract')}>
                          <div className="min-w-0 space-y-1">
                            <p className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                              {entry.title}
                            </p>
                            {entry.certificateCode ? (
                              <Badge variant="outline" className="font-mono text-xs">
                                {entry.certificateCode}
                              </Badge>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell data-label={t('postSealApprovalDrawer.queueColDirection')}>
                          <Badge variant="secondary">
                            {t(`postSealApprovalDrawer.direction.${entry.state.contractDirection}`)}
                          </Badge>
                        </TableCell>
                        <TableCell
                          data-label={t('postSealApprovalDrawer.queueColSealedAt')}
                          className="text-xs text-muted-foreground tabular-nums"
                        >
                          {entry.completedAt ? f.dateTime(entry.completedAt) : '-'}
                        </TableCell>
                        <TableCell data-label={t('postSealApprovalDrawer.queueColStatus')}>
                          <Badge variant={hasPartialProgress ? 'secondary' : 'warning'}>
                            {hasPartialProgress
                              ? t('postSealApprovalDrawer.queueStatusPartial')
                              : t('postSealApprovalDrawer.queueStatusPending')}
                          </Badge>
                        </TableCell>
                        <TableCell
                          data-label={t('postSealApprovalDrawer.queueColActions')}
                          className="text-right"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <div className="flex flex-wrap items-center justify-end gap-1.5 max-sm:justify-start">
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11"
                              onClick={() => setPostSealApprovalItem(entry)}
                              data-testid={`sign-pending-post-seal-open-${entry.envelopeId}`}
                            >
                              {t('postSealApprovalDrawer.queueReviewButton')}
                            </Button>
                            {slug ? (
                              <Link
                                to="/$slug/sign/envelopes/$id"
                                params={{ slug, id: entry.envelopeId }}
                                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                              >
                                {t('postSealApprovalDrawer.queueOpenEnvelope')}
                              </Link>
                            ) : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
              )}
            </div>
          ) : null}

          {smartView !== 'pending_post_seal' &&
          (envelopesQuery.isLoading || (quickView === 'deposit_pending' && renewalsQuery.isLoading)) ? (
            <TableSkeleton columns={5} rows={4} />
          ) : null}
          {smartView !== 'pending_post_seal' && envelopesQuery.isError ? (
            <ErrorText>{errorMessage(envelopesQuery.error)}</ErrorText>
          ) : null}
          {smartView !== 'pending_post_seal' &&
          !envelopesQuery.isError &&
          quickView === 'deposit_pending' &&
          renewalsQuery.isError ? (
            <ErrorText>{errorMessage(renewalsQuery.error)}</ErrorText>
          ) : null}

          {smartView !== 'pending_post_seal' &&
          !envelopesQuery.isLoading &&
          !(quickView === 'deposit_pending' && renewalsQuery.isLoading) &&
          !envelopesQuery.isError &&
          !(quickView === 'deposit_pending' && renewalsQuery.isError) &&
          displayedEnvelopes.length === 0 ? (
            hasSearchQuery ? (
              <EnvelopeMstSearchEmptyCard
                query={searchQuery}
                onReset={() => {
                  setSearchQuery('');
                  setLiveAnnouncement(t('dashboardV2.announceFiltersCleared'));
                }}
              />
            ) : overviewEnvelopes.length === 0 && !hasListSubFilter && tab === 'all' && quickView === 'all' && smartView === 'all' ? (
              <SignEmptyOnboarding
                slug={slug}
                canWriteSign={canWriteSign}
                onCreateNew={() => {
                  setDroppedFile(null);
                  setCreateOpen(true);
                }}
                onOpenStarterTemplates={() => {
                  setDrafterInitialKind(undefined);
                  setDrafterOpen(true);
                }}
              />
            ) : (
              <Empty
                title={t('emptyTitle')}
                hint={t('emptyHint')}
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {canWriteSign ? (
                      <Button
                        type="button"
                        className="min-h-11"
                        onClick={() => {
                          setDroppedFile(null);
                          setCreateOpen(true);
                        }}
                      >
                        {t('createButton')}
                      </Button>
                    ) : null}
                    {slug ? (
                      <Link
                        to="/$slug/sign/templates"
                        params={{ slug }}
                        className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                        data-testid="sign-empty-templates-link"
                      >
                        {t('emptyTemplatesLink')}
                      </Link>
                    ) : null}
                  </div>
                }
              />
            )
          ) : null}

          {smartView !== 'pending_post_seal' && displayedEnvelopes.length > 0 ? (
            <div className="space-y-4" data-testid="sign-envelope-list">
              <DataTable
                stacked
                head={[
                  t('columns.title'),
                  t('columns.recipients'),
                  t('columns.status'),
                  t('columns.createdAt'),
                  t('columns.actions'),
                ]}
              >
                {displayedEnvelopes.map((item) => {
                  const isActive = item.status === 'sent' || item.status === 'in_progress';
                  const isSealed = item.status === 'completed' && item.sealStatus === 'sealed';
                  const showSealWarning =
                    item.sealStatus === 'failed' || (item.status === 'completed' && item.sealStatus === 'pending');
                  const selected = peek.selectedId === item.id;
                  const isStarred = Boolean(item.starred);
                  const showFolderChip = Boolean(item.folderName && activeFolderId !== item.folderId);
                  return (
                    <TableRow
                      key={item.id}
                      data-peek-row={item.id}
                      data-selected={selected ? 'true' : undefined}
                      onClick={(event) => peek.onRowClick(item.id, event)}
                      className={cn(
                        'cursor-pointer',
                        selected ? 'bg-primary/5 shadow-[inset_2px_0_0_var(--primary)]' : 'hover:bg-muted/40',
                      )}
                    >
                      <TableCell data-label={t('columns.title')}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="inline-flex items-center justify-center max-md:min-h-11 max-md:min-w-11"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <Checkbox
                              checked={selectedEnvelopeIds.has(item.id)}
                              onCheckedChange={() => toggleSelectEnvelope(item.id)}
                              aria-label={t('bulkSelection.selectRowAria', { title: item.title })}
                              data-testid={`sign-row-select-${item.id}`}
                            />
                          </span>
                          <button
                            type="button"
                            aria-pressed={isStarred}
                            aria-label={
                              isStarred
                                ? t('starred.unstarAria', { title: item.title })
                                : t('starred.starAria', { title: item.title })
                            }
                            disabled={starPendingId === item.id}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleToggleStar(item);
                            }}
                            className={cn(
                              'inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11 max-md:min-w-11',
                              isStarred ? 'text-warning' : 'text-muted-foreground/40 hover:text-muted-foreground',
                            )}
                            data-testid={`sign-row-star-${item.id}`}
                          >
                            <StarIcon filled={isStarred} className="size-4" />
                          </button>
                          {renderEnvelopeTitleControl(item)}
                          {showFolderChip ? (
                            <span
                              className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground"
                              data-testid={`sign-row-folder-chip-${item.id}`}
                            >
                              <FolderIcon className="size-3 shrink-0" />
                              <span className="max-w-[140px] truncate">{item.folderName}</span>
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('columns.recipients')}>
                        {renderRecipientInitialsCell(item, (viewedAt) =>
                          t('signer.viewedAtTooltip', { date: f.dateTime(viewedAt) }),
                        )}
                      </TableCell>
                      <TableCell data-label={t('columns.status')}>
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <Badge variant={ENVELOPE_BADGE_VARIANT[item.status]}>{t(`statuses.${item.status}`)}</Badge>
                          {item.status === 'draft' &&
                          (item.waitingForMyApproval || (item.approvalStatus && item.approvalStatus !== 'none')) ? (
                            <Badge
                              variant={
                                item.waitingForMyApproval
                                  ? 'warning'
                                  : item.approvalStatus === 'approved'
                                    ? 'success'
                                    : item.approvalStatus === 'changes_requested'
                                      ? 'destructive'
                                      : 'secondary'
                              }
                              data-testid={`sign-envelope-approval-badge-${item.id}`}
                            >
                              {item.waitingForMyApproval
                                ? t('approval.listBadges.waitingForMe')
                                : t(`approval.statuses.${item.approvalStatus ?? 'pending'}`)}
                            </Badge>
                          ) : null}
                          {item.status === 'draft' && item.scheduledSendAt ? (
                            <Badge variant="secondary" data-testid={`sign-envelope-scheduled-badge-${item.id}`}>
                              {t('sendLater.listBadge', {
                                time: formatIctDateTime(Date.parse(item.scheduledSendAt), locale === 'en' ? 'en' : 'vi'),
                              })}
                            </Badge>
                          ) : null}
                          {showSealWarning ? (
                            <Badge variant={item.sealStatus === 'failed' ? 'destructive' : 'warning'}>
                              {t(`sealStatuses.${item.sealStatus ?? 'pending'}`)}
                            </Badge>
                          ) : null}
                        </span>
                      </TableCell>
                      <TableCell data-label={t('columns.createdAt')} className="text-xs text-muted-foreground tabular-nums">
                        {f.dateTime(item.createdAt)}
                      </TableCell>
                      <TableCell data-label={t('columns.actions')} className="text-right">
                        <div className="flex items-center justify-end gap-1.5 max-sm:justify-start">
                          {stuckOnly &&
                          isActive &&
                          canManageEnvelope(item) &&
                          isEnvelopeNotExpired(item) &&
                          !isConfidentialSignSourceKind(item.sourceKind) ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="max-md:min-h-11"
                              loading={pendingRowAction?.id === item.id && pendingRowAction.kind === 'zaloRemind'}
                              disabled={pendingRowAction !== null}
                              onClick={(event) => {
                                event.stopPropagation();
                                void handleCopyZaloReminder(item);
                              }}
                              data-testid={`sign-row-stuck-zalo-nudge-${item.id}`}
                            >
                              {t('pulse.zaloNudgeButton')}
                            </Button>
                          ) : null}
                          {isSealed ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              loading={pendingRowAction?.id === item.id && pendingRowAction.kind === 'sealed'}
                              disabled={pendingRowAction !== null}
                              onClick={(event) => {
                                event.stopPropagation();
                                void handleDownloadSealed(item);
                              }}
                              data-testid={`sign-row-download-${item.id}`}
                            >
                              {t('actions.downloadSealed')}
                            </Button>
                          ) : (
                            renderEnvelopeOpenControl(item.id, 'secondary')
                          )}
                          <DropdownMenu>
                            <DropdownMenuTrigger
                              className={cn(
                                buttonVariants({ variant: 'ghost', size: 'sm' }),
                                'size-8 px-0 max-md:min-h-11 max-md:min-w-11',
                              )}
                              aria-label={t('rowMenu.triggerAria', { title: item.title })}
                              onClick={(event) => event.stopPropagation()}
                              data-testid={`sign-row-menu-${item.id}`}
                            >
                              <MoreHorizontalIcon className="size-4" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-auto min-w-44">
                              <DropdownMenuItem
                                onClick={() => peek.openPeek(item.id)}
                                data-testid={`sign-row-peek-${item.id}`}
                              >
                                {t('rowMenu.peek')}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onClick={() => {
                                  const pendingNotice = pendingNoticeByEnvelopeId.get(item.id);
                                  if (pendingNotice) {
                                    triggerOpenPendingNotice(pendingNotice);
                                  } else if (slug) {
                                    void navigate({
                                      to: '/$slug/sign/envelopes/$id',
                                      params: { slug, id: item.id },
                                    });
                                  }
                                }}
                                data-testid={`sign-row-open-${item.id}`}
                              >
                                {t('rowMenu.openDetail')}
                              </DropdownMenuItem>
                              {isActive && canManageEnvelope(item) ? (
                                <DropdownMenuItem
                                  disabled={pendingRowAction !== null}
                                  onClick={() => void handleCopyZaloLink(item)}
                                  data-testid={`sign-row-zalo-${item.id}`}
                                >
                                  {t('actions.copyZalo')}
                                </DropdownMenuItem>
                              ) : null}
                              {isActive &&
                              canManageEnvelope(item) &&
                              isEnvelopeNotExpired(item) &&
                              !isConfidentialSignSourceKind(item.sourceKind) ? (
                                <DropdownMenuItem
                                  disabled={pendingRowAction !== null}
                                  onClick={() => void handleCopyZaloReminder(item)}
                                  data-testid={`sign-row-zalo-remind-${item.id}`}
                                >
                                  {t('actions.copyZaloReminder')}
                                </DropdownMenuItem>
                              ) : null}
                              {isActive && canActOnEnvelope(item) ? (
                                <DropdownMenuItem
                                  disabled={pendingRowAction !== null}
                                  onClick={() => void handleRemind(item)}
                                  data-testid={`sign-row-remind-${item.id}`}
                                >
                                  {t('actions.remind')}
                                </DropdownMenuItem>
                              ) : null}
                              {canWriteSign && !isConfidentialSignSourceKind(item.sourceKind) ? (
                                <DropdownMenuItem
                                  disabled={pendingRowAction !== null}
                                  onClick={() => void handleDuplicateEnvelope(item)}
                                  data-testid="sign-duplicate-envelope-btn"
                                  data-envelope-id={item.id}
                                >
                                  {t('actions.duplicate')}
                                </DropdownMenuItem>
                              ) : null}
                              {isSealed ? (
                                <DropdownMenuItem
                                  disabled={pendingRowAction !== null}
                                  onClick={() => void handleDownloadSealed(item)}
                                  data-testid={`sign-row-menu-download-${item.id}`}
                                >
                                  {t('actions.downloadSealed')}
                                </DropdownMenuItem>
                              ) : null}
                              {canActOnEnvelope(item) ? (
                                <DropdownMenuItem
                                  onClick={() => setMoveFolderTarget(item)}
                                  data-testid={`sign-row-move-folder-${item.id}`}
                                >
                                  {t('rowMenu.moveToFolder')}
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuItem
                                disabled={starPendingId === item.id}
                                onClick={() => void handleToggleStar(item)}
                                data-testid={`sign-row-menu-star-${item.id}`}
                              >
                                {isStarred ? t('starred.unstarAction') : t('starred.starAction')}
                              </DropdownMenuItem>
                              {canVoidRow(item) ? (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    className="text-destructive focus:text-destructive"
                                    onClick={() => setVoidTarget(item)}
                                    data-testid={`sign-row-void-${item.id}`}
                                  >
                                    {t('rowMenu.voidEnvelope')}
                                  </DropdownMenuItem>
                                </>
                              ) : null}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          ) : null}
          </>
          )}
        </>
      )}
      </div>
      {!isRenewalsTab && !isCounterpartiesTab && !(isWaitingTab && waitingView === 'signers') && selectedEnvelopes.length > 0 ? (
        <StickyActionBar
          placement="sticky"
          data-testid="sign-envelopes-bulk-bar"
          status={t('bulkSelection.selectedCount', { count: String(selectedEnvelopes.length) })}
          actions={
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={bulkActionPending === 'star'}
                disabled={bulkActionPending !== null}
                onClick={() => void handleBulkStar(!allSelectedStarred)}
                data-testid="sign-bulk-select-star-btn"
              >
                {allSelectedStarred ? t('bulkSelection.unstarSelected') : t('bulkSelection.starSelected')}
              </Button>
              {selectedRemindableEnvelopes.length > 0 ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    disabled={bulkActionPending !== null}
                    onClick={() =>
                      setKioskQueueState({ envelopes: selectedRemindableEnvelopes, skipSetup: true })
                    }
                    data-testid="sign-bulk-kiosk-queue-btn"
                  >
                    {t('kioskQueue.bulkButton', { count: String(selectedRemindableEnvelopes.length) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="max-md:min-h-11"
                    disabled={bulkActionPending !== null}
                    onClick={() => {
                      setBatchReminderSource('selection');
                      setBatchReminderOpen(true);
                    }}
                    data-testid="sign-bulk-batch-reminder-btn"
                  >
                    {t('batchReminder.bulkButton', { count: String(selectedRemindableEnvelopes.length) })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    loading={bulkActionPending === 'remind'}
                    disabled={bulkActionPending !== null}
                    onClick={() => void handleBulkRemind()}
                    data-testid="sign-bulk-select-remind-btn"
                  >
                    {t('bulkSelection.remindSelected', { count: String(selectedRemindableEnvelopes.length) })}
                  </Button>
                </>
              ) : null}
              {selectedMovableEnvelopes.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <NativeSelect
                    size="sm"
                    aria-label={t('archiveOrganizer.bulkFolderSelectAria')}
                    value={effectiveBulkTargetFolderId}
                    disabled={bulkActionPending !== null}
                    onChange={(event) => setBulkTargetFolderId(event.target.value)}
                    data-testid="sign-bulk-move-folder-select"
                  >
                    <NativeSelectOption value="">
                      {t('archiveOrganizer.bulkFolderPlaceholder')}
                    </NativeSelectOption>
                    <NativeSelectOption value="__unfiled__">
                      {t('folders.unfiledOption')}
                    </NativeSelectOption>
                    {folders.map((folder) => (
                      <NativeSelectOption key={folder.id} value={folder.id}>
                        {folder.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    loading={bulkActionPending === 'moveFolder'}
                    disabled={bulkActionPending !== null || effectiveBulkTargetFolderId === ''}
                    onClick={() => void handleBulkMoveFolder()}
                    data-testid="sign-bulk-move-folder-btn"
                  >
                    {t('archiveOrganizer.bulkMoveButton', { count: String(bulkMoveBatchCount) })}
                  </Button>
                </div>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={bulkActionPending !== null}
                onClick={() => setSelectedEnvelopeIds(new Set())}
                data-testid="sign-bulk-select-clear-btn"
              >
                {t('bulkSelection.clearSelection')}
              </Button>
            </>
          }
        />
      ) : null}
      </div>

      {activeEnvelope ? (
        <PeekSheet
          open={peek.open}
          onClose={peek.closePeek}
          peekId={peek.peekId}
          data-testid="sign-envelope-peek-sheet"
          title={activeEnvelope.title}
          description={`${t(`statuses.${activeEnvelope.status}`)} · ${t(`routing.${activeEnvelope.routingMode}`)}`}
          badges={
            <>
              <Badge variant={ENVELOPE_BADGE_VARIANT[activeEnvelope.status]}>{t(`statuses.${activeEnvelope.status}`)}</Badge>
              {activeEnvelope.status === 'draft' &&
              (activeEnvelope.waitingForMyApproval ||
                (activeEnvelope.approvalStatus && activeEnvelope.approvalStatus !== 'none')) ? (
                <Badge
                  variant={
                    activeEnvelope.waitingForMyApproval
                      ? 'warning'
                      : activeEnvelope.approvalStatus === 'approved'
                        ? 'success'
                        : activeEnvelope.approvalStatus === 'changes_requested'
                          ? 'destructive'
                          : 'secondary'
                  }
                >
                  {activeEnvelope.waitingForMyApproval
                    ? t('approval.listBadges.waitingForMe')
                    : t(`approval.statuses.${activeEnvelope.approvalStatus ?? 'pending'}`)}
                </Badge>
              ) : null}
              {activeEnvelope.signerSummary.total > 0 ? (
                <Badge variant="secondary">
                  {t('progress', {
                    signed: String(activeEnvelope.signerSummary.signed),
                    total: String(activeEnvelope.signerSummary.total),
                  })}
                </Badge>
              ) : null}
            </>
          }
          positionLabel={common('peek.position', { index: String(peek.activeIndex + 1), total: String(peek.total) })}
          canPrevious={peek.canPrevious}
          canNext={peek.canNext}
          onPrevious={() => peek.step(-1)}
          onNext={() => peek.step(1)}
          actions={
            <>
              {activeEnvelopeIsActive && canManageEnvelope(activeEnvelope) ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={pendingRowAction?.id === activeEnvelope.id && pendingRowAction.kind === 'zalo'}
                  disabled={pendingRowAction !== null}
                  onClick={() => void handleCopyZaloLink(activeEnvelope)}
                  data-testid="sign-peek-copy-zalo"
                >
                  {t('actions.copyZalo')}
                </Button>
              ) : null}
              {activeEnvelopeIsActive &&
              canManageEnvelope(activeEnvelope) &&
              isEnvelopeNotExpired(activeEnvelope) &&
              !isConfidentialSignSourceKind(activeEnvelope.sourceKind) ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={pendingRowAction?.id === activeEnvelope.id && pendingRowAction.kind === 'zaloRemind'}
                  disabled={pendingRowAction !== null}
                  onClick={() => void handleCopyZaloReminder(activeEnvelope)}
                  data-testid="sign-peek-zalo-remind"
                >
                  {t('actions.copyZaloReminder')}
                </Button>
              ) : null}
              {activeEnvelopeIsActive && canActOnEnvelope(activeEnvelope) ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={pendingRowAction?.id === activeEnvelope.id && pendingRowAction.kind === 'remind'}
                  disabled={pendingRowAction !== null}
                  onClick={() => void handleRemind(activeEnvelope)}
                  data-testid="sign-peek-remind"
                >
                  {t('actions.remind')}
                </Button>
              ) : null}
              {activeEnvelopeIsActive && canActOnEnvelope(activeEnvelope) && firstDuePeekSigner ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={
                    startInPersonMutation.isPending &&
                    startInPersonMutation.variables?.envelopeId === activeEnvelope.id &&
                    startInPersonMutation.variables?.signerId === firstDuePeekSigner.id
                  }
                  disabled={startInPersonMutation.isPending}
                  onClick={() => handleStartInPerson(activeEnvelope, firstDuePeekSigner.id)}
                  data-testid="sign-peek-in-person"
                >
                  {t('actions.startInPerson')}
                </Button>
              ) : null}
              {canCreateFollowupFor(activeEnvelope) ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() =>
                    setFollowupTarget({
                      parentEnvelopeId: activeEnvelope.id,
                      parentTitle: activeEnvelope.title,
                      defaultRelationshipKind: isRenewalsTab ? 'renewal' : 'addendum',
                      parentEffectiveDate: activeRenewal?.obligation.effectiveDate ?? null,
                      defaultExpiryDate: activeRenewal?.obligation.expiryDate ?? null,
                      defaultContractValue: activeRenewal?.obligation.contractValue ?? null,
                      defaultCurrency: activeRenewal?.obligation.currency ?? null,
                    })
                  }
                  data-testid="sign-peek-followup-btn"
                >
                  {t('followup.openButton')}
                </Button>
              ) : null}
              {activeEnvelopeIsSealed ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={pendingRowAction?.id === activeEnvelope.id && pendingRowAction.kind === 'sealed'}
                  disabled={pendingRowAction !== null}
                  onClick={() => void handleDownloadSealed(activeEnvelope)}
                  data-testid="sign-peek-download-sealed"
                >
                  {t('actions.downloadSealed')}
                </Button>
              ) : null}
              {renderEnvelopeOpenControl(activeEnvelope.id, 'default', 'sign-peek-open-link')}
            </>
          }
        >
          <SignEnvelopePeekContent
            item={activeEnvelope}
            detail={peekDetailQuery.data}
            detailLoading={peekDetailQuery.isLoading}
            detailError={peekDetailQuery.isError ? peekDetailQuery.error : null}
            renewalEntry={activeRenewal}
            obligationData={peekObligationQuery.data}
            aiAnalysis={peekAiQuery.data}
            canStartInPerson={canActOnEnvelope(activeEnvelope)}
            inPersonPendingSignerId={
              startInPersonMutation.isPending && startInPersonMutation.variables?.envelopeId === activeEnvelope.id
                ? startInPersonMutation.variables.signerId
                : null
            }
            onStartInPerson={(signerId) => handleStartInPerson(activeEnvelope, signerId)}
          />
        </PeekSheet>
      ) : null}

      {archiveExternalOpen ? (
        <Suspense fallback={null}>
          <ArchiveExternalDialog
            key={`archive-${slug}`}
            orgSlug={slug || undefined}
            folders={folders}
            onClose={() => setArchiveExternalOpen(false)}
            onArchived={async (envelopeId) => {
              setArchiveExternalOpen(false);
              toast(t('externalArchive.successToast'));
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
                queryClient.invalidateQueries({ queryKey: ['sign', 'folders'] }),
              ]);
              await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
            }}
          />
        </Suspense>
      ) : null}

      {bulkArchiveOpen ? (
        <Suspense fallback={null}>
          <BulkArchiveExternalDialog
            key={`bulk-archive-${slug}`}
            orgSlug={slug || undefined}
            folders={folders}
            onClose={() => setBulkArchiveOpen(false)}
            onOpenRenewalRadar={() => {
              setBulkArchiveOpen(false);
              setTab('renewals');
            }}
            onOpenEnvelope={(envelopeId) => {
              setBulkArchiveOpen(false);
              void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
            }}
          />
        </Suspense>
      ) : null}

      {createOpen ? (
        <CreateEnvelopeDialog
          key={`${slug}:${createInitialSelfSign ? 'self' : 'std'}`}
          orgSlug={slug || undefined}
          initialFile={droppedFile}
          initialSelfSign={createInitialSelfSign}
          currentUser={
            meQuery.data
              ? {
                  userId: meQuery.data.userId,
                  displayName: meQuery.data.displayName,
                  email: meQuery.data.email,
                }
              : null
          }
          captureContext={(options) =>
            captureEnvelopeSubmitContext({
              slug,
              reqId: docxNoticeReqRef.current,
              includeUserScope: options?.needsUserScope ?? false,
              readSessionId: readCurrentSessionIdStrict,
              resolveScope: resolveScopeForSlug,
            })
          }
          isContextValid={(ctx) =>
            isSameActiveOrgContext(ctx.slug, ctx.reqId) &&
            (ctx.authEpoch === undefined || getDocxNoticeAuthEpoch() === ctx.authEpoch)
          }
          onClose={() => {
            setCreateOpen(false);
            setCreateInitialSelfSign(false);
            setDroppedFile(null);
          }}
          onCreated={async (envelopeId, warnings = [], submitContext, envelopeTitle, options) => {
            const targetSlug = submitContext?.slug ?? slug;
            const targetOrgId = submitContext ? submitContext.orgId : null;
            const targetUserId = submitContext ? submitContext.userId : null;
            const targetSessionId = submitContext?.sessionId ?? null;
            const targetReqId = submitContext?.reqId ?? docxNoticeReqRef.current;
            const targetAuthEpoch = submitContext?.authEpoch;
            const openStudio = Boolean(options?.openStudio);
            await handleEnvelopeCreatedWithWarnings({
              envelopeId,
              envelopeTitle,
              warnings,
              slug: targetSlug,
              orgId: targetOrgId,
              userId: targetUserId,
              sessionId: targetSessionId,
              authEpoch: targetAuthEpoch,
              resolveCurrentSessionId: readCurrentSessionIdStrict,
              resolveUserScope:
                targetUserId && targetOrgId
                  ? undefined
                  : () => resolveScopeForSlug(targetSlug, targetSessionId),
              isCurrentContext: () =>
                isSameActiveOrgContext(targetSlug, targetReqId) &&
                (targetAuthEpoch === undefined || getDocxNoticeAuthEpoch() === targetAuthEpoch),
              hasOtherPendingNotice: () =>
                pendingDocxNoticesRef.current.some((n) => n.envelopeId !== envelopeId),
              onPendingNoticeAction: syncPendingNoticeAction,
              setCreateOpen: (open) => {
                setCreateOpen(open);
                if (!open) {
                  setCreateInitialSelfSign(false);
                  setDroppedFile(null);
                }
              },
              setCreatedDocxNotice: () => {},
              invalidateEnvelopes: () =>
                queryClient.invalidateQueries({
                  queryKey: targetSlug ? ['sign', 'envelopes', targetSlug] : ['sign', 'envelopes'],
                }),
              navigateToEnvelope: (navSlug, navId) =>
                openStudio
                  ? navigate({ href: buildEnvelopePrepareStudioHref(navSlug, navId) })
                  : navigate({ to: '/$slug/sign/envelopes/$id', params: { slug: navSlug, id: navId } }),
            });
          }}
        />
      ) : null}

      <Dialog
        open={sharedLinkDialog !== null || inPersonModal !== null}
        onOpenChange={(next) => {
          if (!next) {
            inPersonReqRef.current += 1;
            setInPersonModal(null);
            setSharedLinkDialog(null);
          }
        }}
      >
        <DialogContent
          className="sm:max-w-lg"
          closeLabel={common('close')}
          data-testid={inPersonModal ? 'sign-peek-in-person-dialog' : undefined}
        >
          <DialogHeader>
            <DialogTitle>{inPersonModal ? t('inPersonDialog.title') : sharedLinkDialog?.title}</DialogTitle>
            <DialogDescription>
              {inPersonModal
                ? t('inPersonDialog.description', {
                    signer: inPersonModal.signerName || inPersonModal.envelopeTitle,
                  })
                : sharedLinkDialog
                  ? t('actions.linkCopiedToast')
                  : null}
            </DialogDescription>
          </DialogHeader>
          {inPersonModal ? (
            <div className="space-y-3">
              <Alert>
                <AlertDescription>{t('inPersonDialog.securityNotice')}</AlertDescription>
              </Alert>
              {inPersonModal.session ? (
                <>
                  <div className="space-y-1.5">
                    <CopyField
                      value={inPersonModal.session.url}
                      label={t('inPersonDialog.urlLabel')}
                      copyLabel={t('inPersonDialog.copyIncognitoButton')}
                      onCopied={() => toast(t('inPersonDialog.copiedIncognitoToast'))}
                    />
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('inPersonDialog.expiresAtHint', { time: f.dateTime(inPersonModal.session.expiresAt) })}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <a
                      href={inPersonModal.session.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={buttonVariants({ size: 'sm', variant: 'default' })}
                    >
                      {t('inPersonDialog.openIsolatedTabButton')}
                    </a>
                  </div>
                </>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    loading={startInPersonMutation.isPending}
                    onClick={() => {
                      const reqId = inPersonReqRef.current + 1;
                      inPersonReqRef.current = reqId;
                      startInPersonMutation.mutate({
                        envelopeId: inPersonModal.envelopeId,
                        envelopeTitle: inPersonModal.envelopeTitle,
                        signerId: inPersonModal.signerId,
                        signerName: inPersonModal.signerName,
                        reqId,
                      });
                    }}
                    data-testid="sign-peek-in-person-mint-btn"
                  >
                    {t('inPersonDialog.mintButton')}
                  </Button>
                </div>
              )}
            </div>
          ) : sharedLinkDialog ? (
            <div id="shared-sign-link-url">
              <CopyField
                value={sharedLinkDialog.url}
                label={sharedLinkDialog.title}
                copyLabel={t('actions.copyZalo')}
                onCopied={() => toast(t('actions.linkCopiedToast'))}
              />
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant={inPersonModal ? 'outline' : 'default'}
              onClick={() => {
                inPersonReqRef.current += 1;
                setInPersonModal(null);
                setSharedLinkDialog(null);
              }}
            >
              {common('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {diffOpen ? (
        <Suspense fallback={null}>
          <VersionDiffDialog
            open={diffOpen}
            onOpenChange={(next) => {
              setDiffOpen(next);
              if (!next) setDiffInitialPair(null);
            }}
            existingEnvelopes={diffInitialPair ? diffInitialPair.envelopes : items}
            initialV1EnvelopeId={diffInitialPair?.v1EnvelopeId}
            initialV2EnvelopeId={diffInitialPair?.v2EnvelopeId}
            onEnvelopeCreated={async (envelopeId) => {
              await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              if (slug) {
                await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
          />
        </Suspense>
      ) : null}

      {dossierOpen ? (
        <Suspense fallback={null}>
          <AuditDossierDialog
            open={dossierOpen}
            onOpenChange={setDossierOpen}
            orgSlug={slug || undefined}
            canUseVy={canAskVy}
          />
        </Suspense>
      ) : null}

      {teamDigestOpen ? (
        <Suspense fallback={null}>
          <SignTeamDigestDialog
            open={teamDigestOpen}
            onOpenChange={setTeamDigestOpen}
            slug={slug}
            canUseVy={canAskVy}
            members={orgQuery.data?.members}
          />
        </Suspense>
      ) : null}

      {drafterOpen ? (
        <Suspense fallback={null}>
          <ContractDrafterDialog
            open={drafterOpen}
            onOpenChange={(next) => {
              setDrafterOpen(next);
              if (!next) setDrafterInitialKind(undefined);
            }}
            initialKind={drafterInitialKind}
            defaultPartyAName={defaultPartyAName}
            orgSlug={slug}
            hasWriterRole={canWriteSign}
            onEnvelopeCreated={async (envelopeId) => {
              await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              if (slug) {
                await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
            onTemplateCreated={async () => {
              await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
              if (slug) {
                await navigate({ to: '/$slug/sign/templates', params: { slug } });
              }
            }}
          />
        </Suspense>
      ) : null}

      {followupTarget ? (
        <Suspense fallback={null}>
          <FollowupEnvelopeDialog
            parentEnvelopeId={followupTarget.parentEnvelopeId}
            parentTitle={followupTarget.parentTitle}
            defaultRelationshipKind={followupTarget.defaultRelationshipKind}
            parentEffectiveDate={followupTarget.parentEffectiveDate}
            defaultExpiryDate={followupTarget.defaultExpiryDate}
            defaultContractValue={followupTarget.defaultContractValue}
            defaultCurrency={followupTarget.defaultCurrency}
            onClose={() => setFollowupTarget(null)}
            onCreated={async (newEnvelopeId) => {
              setFollowupTarget(null);
              await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              if (slug) {
                await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
              }
            }}
          />
        </Suspense>
      ) : null}

      <RenewalAddendumHost
        slug={slug}
        entry={renewalAddendumEntry}
        onClose={() => setRenewalAddendumEntry(null)}
        onCreated={async (newEnvelopeId) => {
          setRenewalAddendumEntry(null);
          await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
          if (slug) {
            await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: newEnvelopeId } });
          }
        }}
      />

      {moveFolderTarget ? (
        <Suspense fallback={null}>
          <MoveToFolderDialog
            envelope={moveFolderTarget}
            folders={folders}
            canAskVy={canAskVy}
            onClose={() => setMoveFolderTarget(null)}
            onMoved={refreshFoldersAndEnvelopes}
          />
        </Suspense>
      ) : null}

      {canWriteSign && archiveOrganizerOpen ? (
        <Suspense fallback={null}>
          <PostSignArchiveOrganizerDialog
            key={`archive-organizer-${slug}`}
            open={archiveOrganizerOpen}
            onOpenChange={setArchiveOrganizerOpen}
            orgSlug={slug || undefined}
            envelopes={(allEnvelopesQuery.data?.items ?? overviewEnvelopes).filter((item) => canActOnEnvelope(item))}
            folders={folders}
            onChanged={refreshFoldersAndEnvelopes}
          />
        </Suspense>
      ) : null}

      {voidTarget ? (
        <Suspense fallback={null}>
          <VoidEnvelopeDialog
            envelope={voidTarget}
            onClose={() => setVoidTarget(null)}
            onVoided={refreshFoldersAndEnvelopes}
          />
        </Suspense>
      ) : null}

      {kioskQueueState ? (
        <Suspense fallback={null}>
          <SignCounterKioskQueueDialog
            open
            onOpenChange={(next) => {
              if (!next) setKioskQueueState(null);
            }}
            envelopes={kioskQueueState.envelopes}
            skipSetup={kioskQueueState.skipSetup}
            onQueueChanged={async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
                queryClient.invalidateQueries({ queryKey: ['sign', 'envelope'] }),
              ]);
            }}
          />
        </Suspense>
      ) : null}
      {mountAnalyticsDrawer ? (
        <Suspense fallback={null}>
          <SignAnalyticsDrawer
            open={analyticsOpen}
            onOpenChange={setAnalyticsOpen}
            slug={slug}
          />
        </Suspense>
      ) : null}
      {mountFieldResponsesDrawer ? (
        <Suspense fallback={null}>
          <SignFieldResponsesDrawer
            open={fieldResponsesOpen}
            onOpenChange={setFieldResponsesOpen}
            slug={slug}
            triggerRef={fieldResponsesTriggerRef}
            initialFolderId={
              activeFolderId &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(activeFolderId) &&
              folders.some((fd) => fd.id === activeFolderId)
                ? activeFolderId
                : null
            }
            folders={folders}
            canAskVy={canAskVy}
          />
        </Suspense>
      ) : null}
      {mountPolicyTracker ? (
        <Suspense fallback={null}>
          <PolicyAckTrackerDialog
            open={policyTrackerOpen}
            onOpenChange={setPolicyTrackerOpen}
            envelopes={allEnvelopesQuery.data?.items ?? overviewEnvelopes}
            slug={slug}
            orgName={currentOrgInfo?.name ?? null}
            hasMore={(allEnvelopesQuery.data?.items ?? overviewEnvelopes).length >= 100}
            canManage={canWriteSign}
            canCopyIndividualLink={(env) => canManageEnvelope(env) && isEnvelopeNotExpired(env)}
            onCopyIndividualLink={handleCopyZaloReminder}
          />
        </Suspense>
      ) : null}
      {mountMonthlyRegister ? (
        <Suspense fallback={null}>
          <MonthlyContractRegisterDrawer
            open={monthlyRegisterOpen}
            onOpenChange={setMonthlyRegisterOpen}
            slug={slug}
            orgName={currentOrgInfo?.name ?? null}
            orgTaxCode={orgQuery.data?.taxCode ?? null}
            orgTaxCodeLoading={hasOrgQuery && orgQuery.isLoading}
            orgTaxCodeUnknown={
              hasOrgQuery &&
              !orgQuery.isLoading &&
              (orgQuery.isError || !orgQuery.data?.taxCode?.trim())
            }
            canAskVy={canAskVy}
          />
        </Suspense>
      ) : null}
      {mountBatchReminder ? (
        <Suspense fallback={null}>
          <BatchReminderDrawer
            open={batchReminderOpen}
            onOpenChange={setBatchReminderOpen}
            envelopes={batchReminderEnvelopes}
            slug={slug}
            orgName={currentOrgInfo?.name ?? null}
            canWriteSign={canWriteSign}
            canSendEmail={(id) => {
              const target = batchReminderEnvelopes.find((item) => item.id === id);
              return target ? canActOnEnvelope(target) : false;
            }}
          />
        </Suspense>
      ) : null}
      {mountOnboardingPacketDrawer ? (
        <OnboardingPacketDrawer
          open={onboardingPacketOpen}
          onOpenChange={setOnboardingPacketOpen}
          slug={slug}
          currentUser={{
            name: meQuery.data?.displayName ?? meQuery.data?.email ?? null,
            email: meQuery.data?.email ?? null,
          }}
          teamMembers={orgQuery.data?.slug === slug ? orgQuery.data.members : undefined}
        />
      ) : null}
      {slug && mountPostSealApprovalDrawer ? (
        <PostSealApprovalDrawer
          open={postSealApprovalItem !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPostSealApprovalItem(null);
          }}
          slug={slug}
          item={postSealApprovalItem}
          canEdit={canWriteSign}
          onCompleted={() => {
            setPostSealApprovalItem(null);
          }}
        />
      ) : null}
      <SignShortcutsDialog
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        canWriteSign={canWriteSign}
      />
    </PageCanvas>
  );
}
