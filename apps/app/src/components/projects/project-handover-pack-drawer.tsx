// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31C Slice 2 (#10194): Lazy-loaded Client Handover Pack & Internal Retrospective Drawer.
// Isolates form/editor state inside child tab subcomponents so typing never re-renders the outer project workspace.
// Enforces client-safe Print/PDF export, explicit human confirmation before Client Portal publish,
// manager-only internal margin visibility, 1-click Wiki save with masked-null safety, and Slice 3 @Vy slots.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  NOTE_TITLE_MAX,
  PROJECT_HANDOVER_PACK_ACTION_ITEMS_MAX,
  PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX,
  PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX,
  PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX,
  PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX,
  PROJECT_PORTAL_UPDATE_BODY_MAX,
  PROJECT_PORTAL_UPDATE_TITLE_MAX,
  vietnamToday,
  type ProjectHandoverPack,
  type ProjectHandoverPackKind,
  type ProjectHandoverPackListResult,
  type ProjectHandoverPackSnapshot,
  type ProjectHandoverPackStatus,
  type ProjectHandoverRetroActionItem,
  type ProjectHandoverRetroActionItemInput,
  type ProjectHandoverSnapshotBudget,
  type ProjectHandoverSnapshotHours,
  type ProjectHandoverSnapshotMilestone,
  type ProjectHandoverSnapshotPortal,
  type ProjectHandoverSnapshotRetainer,
  type ProjectMarginSummary,
  type ProjectPortalLinkItem,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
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
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled, useEmailAppEnabled } from '../../lib/cross-app-modules.ts';
import { usePrintInLight } from '../../lib/print.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import {
  formatDecimalHours,
  formatDecimalMoney,
  formatSignedDecimalMoney,
} from '../../lib/projects-time.ts';
import { toast } from '../../lib/toast.ts';
import { notesInstalled } from '../notes-panel.tsx';
import { SafeRoadmapMarkdown } from '../roadmap-markdown.tsx';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';
import { ProjectHandoverEmailEnrollCard } from './project-handover-email-enroll-card.tsx';
import { ProjectHandoverVyBar } from './project-handover-vy-bar.tsx';
import {
  ProjectHandoverEsignDialog,
  esignStatusBadgeVariant,
  handoverEsignPollMs,
  normalizeEsignStatusKey,
} from './project-esign-handoff-dialogs.tsx';
import { ProjectEsignVyBar } from './project-esign-vy-bar.tsx';

const ZERO = money('0');

export interface HandoverPackDrawerProject {
  id: string;
  name: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  canWrite: boolean;
  canManage: boolean;
}

export interface HandoverPackVyRetroDraft {
  retroWhatWentWell?: string;
  retroWhatToImprove?: string;
  retroActionItems?: ProjectHandoverRetroActionItemInput[];
}

export interface HandoverPackVySlotContext {
  pack: ProjectHandoverPack;
  projectId: string;
  canEditClientSummary: boolean;
  canEditRetro: boolean;
  onApplyClientSummary: (markdown: string, title?: string) => void;
  onApplyRetro: (draft: HandoverPackVyRetroDraft) => void;
}

export type HandoverPackVySlot = ReactNode | ((ctx: HandoverPackVySlotContext) => ReactNode);

export interface ProjectHandoverPackDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: HandoverPackDrawerProject;
  slug: string;
  /** Optional extension slot for Wave 31C Slice 3 (@Vy client handover drafter). */
  clientVySlot?: HandoverPackVySlot | undefined;
  /** Optional extension slot for Wave 31C Slice 3 (@Vy internal retrospective drafter). */
  retroVySlot?: HandoverPackVySlot | undefined;
  /** Optional SSR/test overrides so unit tests can inspect drawer states deterministically. */
  initialListData?: ProjectHandoverPackListResult | undefined;
  initialPortalLinks?: readonly ProjectPortalLinkItem[] | undefined;
  initialTab?: 'client' | 'retro' | undefined;
  initialPrintOpen?: boolean | undefined;
  notesEnabled?: boolean | undefined;
  emailEnabled?: boolean | undefined;
  signEnabled?: boolean | undefined;
  providerDefaultName?: string | null | undefined;
  /** Optional extension slot for Wave 34A Slice 3 (@Vy handover eSign warranty/legal assist). */
  esignVySlot?: ReactNode | undefined;
  onUpdated?: (() => Promise<void> | void) | undefined;
}

interface ActionItemDraftRow {
  localId: string;
  title: string;
  owner: string;
  dueOn: string;
  createSop: boolean;
}

interface HandoverMutationContext {
  originOrg: string | null;
  originProjectId: string;
  originEpoch: number;
}

const PACK_STATUS_BADGE_VARIANT: Record<ProjectHandoverPackStatus, 'secondary' | 'warning' | 'success'> = {
  draft: 'secondary',
  approved: 'warning',
  published_to_portal: 'success',
};

/** Default client-facing title matching Slice 1 backend defaults. */
export function defaultHandoverPackTitle(
  kind: ProjectHandoverPackKind,
  projectName: string,
  locale: 'vi' | 'en',
): string {
  const cleanName = projectName.trim() || (locale === 'vi' ? 'Dự án' : 'Project');
  if (locale === 'en') {
    return kind === 'retainer_end'
      ? `Retainer Cycle Handover - ${cleanName}`
      : `Client Handover Pack - ${cleanName}`;
  }
  return kind === 'retainer_end'
    ? `Bàn giao chu kỳ Retainer - ${cleanName}`
    : `Gói bàn giao hoàn tất - ${cleanName}`;
}

/** Extracts the leading Markdown H1 title from clientSummaryMd, falling back to the default pack title. */
export function extractHandoverPackTitle(
  pack: Pick<ProjectHandoverPack, 'kind' | 'clientSummaryMd' | 'snapshot'>,
  fallbackProjectName: string,
  locale: 'vi' | 'en',
): string {
  const lines = pack.clientSummaryMd.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^#\s+(.+)$/.exec(trimmed);
    if (match && match[1]) {
      return match[1].trim().slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX);
    }
    break;
  }
  return defaultHandoverPackTitle(pack.kind, pack.snapshot.project.name || fallbackProjectName, locale);
}

/** Applies an edited title to the top H1 heading of clientSummaryMd without disturbing the body. */
export function applyTitleToClientSummaryMd(summaryMd: string, nextTitle: string): string {
  const cleanTitle = nextTitle.trim().slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX);
  if (!cleanTitle) return summaryMd;
  const normalized = summaryMd.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim() !== '');
  if (firstNonEmptyIdx === -1) {
    return `# ${cleanTitle}`;
  }
  if (/^#\s+/.test(lines[firstNonEmptyIdx]!.trim())) {
    lines[firstNonEmptyIdx] = `# ${cleanTitle}`;
    return lines.join('\n');
  }
  return `# ${cleanTitle}\n\n${normalized.trimStart()}`;
}

/**
 * Computes the effective Markdown to save and dirty state for Tab 1.
 * Clearing the title input alone is treated as a no-op (non-dirty) rather than trapping Save/Approve.
 */
export function computeClientHandoverDraftState(
  savedSummaryMd: string,
  savedTitle: string,
  titleDraft: string,
  summaryDraft: string,
): { effectiveSummaryForSave: string; isDirty: boolean } {
  const trimmedTitle = titleDraft.trim();
  const titleChanged = trimmedTitle !== '' && trimmedTitle !== savedTitle.trim();
  const effectiveSummaryForSave = titleChanged
    ? applyTitleToClientSummaryMd(summaryDraft, trimmedTitle)
    : summaryDraft;
  const isDirty = effectiveSummaryForSave.trim() !== savedSummaryMd.trim() || titleChanged;
  return { effectiveSummaryForSave, isDirty };
}

/** Deterministic client-safe milestone completion counter from snapshot. */
export function summarizeHandoverMilestones(snapshot: ProjectHandoverPackSnapshot): {
  completed: number;
  signed: number;
  total: number;
} {
  let completed = 0;
  let signed = 0;
  for (const ms of snapshot.milestones) {
    if (ms.status === 'completed' || ms.acceptedAt !== null) {
      completed += 1;
    }
    if (ms.acceptanceCertificateCode !== null) {
      signed += 1;
    }
  }
  return { completed, signed, total: snapshot.milestones.length };
}

/** Client-safe billed total derived strictly via exact Decimal comparisons (zero JS float math). */
export function resolveHandoverBilledTotal(
  budget: ProjectHandoverSnapshotBudget | null,
): { amount: string; currency: string; source: 'invoiced' | 'billable' } | null {
  if (!budget) return null;
  if (money(budget.invoicedAmount).greaterThan(ZERO)) {
    return { amount: budget.invoicedAmount, currency: budget.currency, source: 'invoiced' };
  }
  return { amount: budget.spentBillableAmount, currency: budget.currency, source: 'billable' };
}

function toActionItemDraftRows(items: readonly ProjectHandoverRetroActionItem[]): ActionItemDraftRow[] {
  return items.map((item, idx) => ({
    localId: `retro-item-${idx}-${item.title.slice(0, 16)}`,
    title: item.title,
    owner: item.owner ?? '',
    dueOn: item.dueOn ?? '',
    createSop: item.createSop,
  }));
}

function serializeActionItemsForCompare(items: readonly ActionItemDraftRow[]): string {
  return JSON.stringify(
    items
      .filter((row) => row.title.trim() !== '')
      .map((row) => ({
        title: row.title.trim(),
        owner: row.owner.trim() || null,
        dueOn: row.dueOn.trim() || null,
        createSop: row.createSop,
      })),
  );
}

function toActionItemInputs(rows: readonly ActionItemDraftRow[]): ProjectHandoverRetroActionItemInput[] {
  return rows
    .filter((row) => row.title.trim() !== '')
    .map((row) => ({
      title: row.title.trim(),
      owner: row.owner.trim() ? row.owner.trim() : null,
      dueOn: row.dueOn.trim() ? row.dueOn.trim() : null,
      createSop: row.createSop,
    }));
}

function renderVySlot(slot: HandoverPackVySlot | undefined, ctx: HandoverPackVySlotContext): ReactNode {
  if (!slot) return null;
  return typeof slot === 'function' ? slot(ctx) : slot;
}

export interface HandoverPackPrintDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packTitle: string;
  projectName: string;
  kind: ProjectHandoverPackKind;
  status: ProjectHandoverPackStatus;
  createdAt: string;
  approvedAt: string | null;
  clientSummaryMd: string;
  hours: ProjectHandoverSnapshotHours;
  budget: ProjectHandoverSnapshotBudget | null;
  retainer: ProjectHandoverSnapshotRetainer | null;
  milestones: readonly ProjectHandoverSnapshotMilestone[];
  portal: ProjectHandoverSnapshotPortal;
  onPrint?: (() => void) | undefined;
}

/**
 * Strictly client-safe Print / Save-as-PDF preview dialog.
 * By design, its props do not accept internalMargin, expenses, or retrospective notes,
 * ensuring zero internal leakage in Print/PDF exports.
 */
export function HandoverPackPrintDialog({
  open,
  onOpenChange,
  packTitle,
  projectName,
  kind,
  status,
  createdAt,
  approvedAt,
  clientSummaryMd,
  hours,
  budget,
  retainer,
  milestones,
  portal,
  onPrint,
}: HandoverPackPrintDialogProps) {
  const t = useTranslations('projects.handoverPack');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  usePrintInLight();

  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const billed = resolveHandoverBilledTotal(budget);
  const completedMilestones = milestones.filter((m) => m.status === 'completed' || m.acceptedAt !== null).length;

  const triggerPrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] max-w-4xl overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="handover-pack-print-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{t('printDialogTitle')}</DialogTitle>
          <DialogDescription>{t('printDialogDesc')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-end gap-2 print:hidden">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              data-testid="handover-print-close-btn"
            >
              {tc('close')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              onClick={triggerPrint}
              data-testid="handover-print-trigger-btn"
            >
              <ProjectIcon name="file" className="size-4" />
              <span>{t('printTriggerBtn')}</span>
            </Button>
          </div>

          <article
            className="handover-pack-print-sheet space-y-5 rounded-lg border border-border bg-background p-6 text-sm text-foreground print:rounded-none print:border-0 print:p-0"
            aria-label={packTitle}
            data-testid="handover-pack-print-sheet"
          >
            <header className="space-y-2 border-b border-border pb-4">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="outline">{t(`kinds.${kind}`)}</Badge>
                <Badge variant={PACK_STATUS_BADGE_VARIANT[status]}>{t(`status.${status}`)}</Badge>
                <span>{t('printGeneratedMeta', { date: formatDay(createdAt) })}</span>
                {approvedAt && <span>{t('approvedAtMeta', { date: formatDay(approvedAt) })}</span>}
              </div>
              <h2 className="text-xl font-bold tracking-tight text-foreground" data-testid="handover-print-title">
                {packTitle}
              </h2>
              <p className="text-xs text-muted-foreground">{projectName}</p>
            </header>

            <section
              className="grid grid-cols-2 gap-3 sm:grid-cols-4 print:grid-cols-4"
              data-testid="handover-print-metrics"
            >
              <div className="rounded-lg border border-border/70 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.milestonesLabel')}</p>
                <p className="mt-1 text-base font-semibold tabular-nums">
                  {completedMilestones}/{milestones.length}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.deliverablesLabel')}</p>
                <p className="mt-1 text-base font-semibold tabular-nums">
                  {portal.approvedDeliverableCount}/{portal.deliverableCount}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.hoursLabel')}</p>
                <p className="mt-1 text-base font-semibold tabular-nums">
                  {t('metrics.hoursValue', { hours: formatDecimalHours(hours.totalLoggedHours, locale) })}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.billedLabel')}</p>
                <p className="mt-1 text-base font-semibold tabular-nums">
                  {billed
                    ? `${formatDecimalMoney(billed.amount, locale)} ${billed.currency}`
                    : t('metrics.billedUnset')}
                </p>
              </div>
            </section>

            {retainer?.configured && (
              <section className="rounded-lg border border-border/70 p-3 text-xs">
                <p className="font-semibold text-foreground">
                  {t('retainerStripTitle', { period: retainer.periodKey ?? '-' })}
                </p>
                <p className="mt-1 text-muted-foreground tabular-nums">
                  {t('retainerStripSummary', {
                    used: formatDecimalHours(retainer.usedBillableHours, locale),
                    cap: retainer.effectiveCapHours ? formatDecimalHours(retainer.effectiveCapHours, locale) : '-',
                    remaining: retainer.remainingHours ? formatDecimalHours(retainer.remainingHours, locale) : '0',
                  })}
                </p>
              </section>
            )}

            <section className="space-y-2" data-testid="handover-print-summary">
              {clientSummaryMd.trim() ? (
                <SafeRoadmapMarkdown markdown={clientSummaryMd} />
              ) : (
                <p className="text-sm text-muted-foreground">{t('previewEmpty')}</p>
              )}
            </section>

            {milestones.length > 0 && (
              <section className="space-y-2 border-t border-border pt-4 print:break-inside-avoid">
                <h3 className="text-sm font-semibold text-foreground">{t('printMilestonesHeading')}</h3>
                <ul className="space-y-1.5 text-sm">
                  {milestones.map((ms) => (
                    <li
                      key={ms.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2"
                    >
                      <span className="font-medium text-foreground">{ms.name}</span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {t('printMilestoneTasks', { done: ms.doneTaskCount, total: ms.taskCount })}
                        {ms.acceptanceCertificateCode
                          ? ` · ${t('printMilestoneCert', { code: ms.acceptanceCertificateCode })}`
                          : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {portal.deliverables.length > 0 && (
              <section className="space-y-2 border-t border-border pt-4 print:break-inside-avoid">
                <h3 className="text-sm font-semibold text-foreground">{t('printDeliverablesHeading')}</h3>
                <ul className="space-y-1.5 text-sm">
                  {portal.deliverables.map((item) => {
                    const verdictLabel =
                      item.latestVerdict === 'approved'
                        ? t('printDeliverableApproved')
                        : item.latestVerdict === 'changes_requested'
                          ? t('printDeliverableChanges')
                          : item.approvalRequired
                            ? t('printDeliverablePending')
                            : t('printDeliverableShared');
                    return (
                      <li
                        key={item.portalTaskId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2"
                      >
                        <span className="text-foreground">{item.title}</span>
                        <Badge variant={item.latestVerdict === 'approved' ? 'success' : 'outline'}>
                          {verdictLabel}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </article>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Manager-only internal margin KPI card rendered strictly in Tab 2 (never Print/PDF or Client Portal). */
function InternalMarginKpiCard({
  margin,
  locale,
}: {
  margin: ProjectMarginSummary;
  locale: 'vi' | 'en';
}) {
  const t = useTranslations('projects.handoverPack');
  const marginToneClass =
    margin.marginStatus === 'negative'
      ? 'text-destructive'
      : margin.marginStatus === 'thin'
        ? 'text-warning'
        : 'text-foreground';

  return (
    <Card className="border-warning/30 bg-muted/20" data-testid="handover-internal-margin-card">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">{t('internalMarginTitle')}</h3>
            <Badge variant="warning" data-testid="handover-internal-margin-badge">
              {t('internalMarginBadge')}
            </Badge>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('internalMarginPrivateHint')}</p>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="rounded-lg border border-border/60 bg-background px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('internalActualCostLabel')}</p>
            <p
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="handover-internal-actual-cost"
            >
              {formatDecimalMoney(margin.totalActualCostAmount, locale)} {margin.currency}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {t('internalCostBreakdown', {
                hours: formatDecimalHours(margin.laborHoursTotal, locale),
                labor: formatDecimalMoney(margin.laborCostAmount, locale),
                count: margin.expenseCount,
                expenses: formatDecimalMoney(margin.expenseTotalAmount, locale),
              })}
            </p>
          </div>

          <div className="rounded-lg border border-border/60 bg-background px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('internalGrossMarginLabel')}</p>
            <p
              className={cn('mt-0.5 text-sm font-semibold tabular-nums', marginToneClass)}
              data-testid="handover-internal-gross-margin"
            >
              {margin.grossMarginAmount !== null
                ? `${formatSignedDecimalMoney(margin.grossMarginAmount, locale)} ${margin.currency}`
                : '-'}
              {margin.grossMarginPct !== null
                ? ` (${formatSignedDecimalMoney(margin.grossMarginPct, locale)}%)`
                : ''}
            </p>
          </div>

          <div className="rounded-lg border border-border/60 bg-background px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('internalWeeklyBurnLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {formatDecimalMoney(margin.weeklyBurnRateAmount, locale)} {margin.currency}
            </p>
          </div>

          <div className="rounded-lg border border-border/60 bg-background px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('internalRunwayLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {margin.estimatedRunwayWeeks !== null
                ? t('internalRunwayWeeks', {
                    weeks: formatDecimalMoney(margin.estimatedRunwayWeeks, locale),
                  })
                : t('internalRunwayUnset')}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/** Handover Acceptance eSign Card (Wave 34A Slice 2, #10676). Strictly mounted only when Sign is active, project is non-private, and caller can manage. */
function HandoverPackEsignCard({
  pack,
  project,
  slug,
  canManage,
  isArchived,
  providerDefaultName,
  esignVySlot,
  onPackUpdated,
}: {
  pack: ProjectHandoverPack;
  project: HandoverPackDrawerProject;
  slug: string;
  canManage: boolean;
  isArchived: boolean;
  providerDefaultName?: string | null | undefined;
  esignVySlot?: ReactNode | undefined;
  onPackUpdated: (nextPack: ProjectHandoverPack) => Promise<void>;
}) {
  const t = useTranslations('projects.handoverPack.esign');
  const f = useFormat();
  const qc = useQueryClient();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [syncBanner, setSyncBanner] = useState<string | null>(null);
  const syncKeyRef = useRef<string | null>(null);
  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  const storedEsign = pack.snapshot.esign ?? null;
  const linkedEnvelopeId = storedEsign?.envelopeId ?? null;

  const statusQuery = useQuery({
    ...orpc.projects.handoverPack.esignStatus.queryOptions({
      input: { projectId: project.id, packId: pack.id },
    }),
    enabled: linkedEnvelopeId !== null,
    refetchInterval: (query) => handoverEsignPollMs(query.state.data),
    retry: false,
  });

  const statusData = statusQuery.data;
  const activeEnvelopeId = statusData?.envelopeId ?? linkedEnvelopeId;
  const statusKey = statusData?.envelopeStatus ? normalizeEsignStatusKey(statusData.envelopeStatus) : null;
  const certificateCode = statusData?.certificateCode ?? storedEsign?.certificateCode ?? null;
  const signedAt = statusData?.signedAt ?? storedEsign?.signedAt ?? null;
  const verifyPath =
    statusData?.certificateVerifyPath &&
    statusData.certificateVerifyPath.startsWith('/-/sign/') &&
    !statusData.certificateVerifyPath.includes('..') &&
    !statusData.certificateVerifyPath.includes('//')
      ? statusData.certificateVerifyPath
      : certificateCode
        ? `/-/sign/verify#code=${encodeURIComponent(certificateCode)}`
        : null;
  const isSealing =
    statusData?.envelopeStatus === 'completed' &&
    (statusData.sealStatus === null || statusData.sealStatus === 'pending');

  const syncMutation = useMutation(
    orpc.projects.handoverPack.syncEsign.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        syncKeyRef.current = null;
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originProjectId !== projectIdRef.current ||
          ctx.originEpoch !== getCacheEpoch(qc)
        ) {
          return;
        }
        await onPackUpdated(res.pack);
        void qc.invalidateQueries({ queryKey: orpc.projects.handoverPack.key() });
        setSyncBanner(res.synced ? t('syncSuccessSigned') : t('syncNoChange'));
      },
    }),
  );

  const handleSync = () => {
    if (isArchived || syncMutation.isPending) return;
    if (!syncKeyRef.current) {
      syncKeyRef.current = crypto.randomUUID();
    }
    setSyncBanner(null);
    syncMutation.mutate({
      projectId: project.id,
      packId: pack.id,
      idempotencyKey: syncKeyRef.current,
    });
  };

  const canSendNew = !isArchived && (activeEnvelopeId === null || statusData?.needsRelink === true);
  const canSync = !isArchived && statusData?.canSync === true;

  return (
    <Card data-testid="handover-esign-card">
      <CardContent className="space-y-3 p-4">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('hint')}</p>
        </div>

        {activeEnvelopeId && (
          <div
            className="flex flex-wrap items-center gap-2 text-xs"
            aria-live="polite"
            data-testid="handover-esign-status-bar"
          >
            {statusKey && (
              <Badge
                variant={esignStatusBadgeVariant(statusKey)}
                data-testid="handover-esign-status-badge"
              >
                {t(`status.${statusKey}`)}
              </Badge>
            )}
            {(statusKey === 'sent' || statusKey === 'in_progress') &&
              statusData &&
              statusData.totalSigners > 0 && (
                <span className="text-muted-foreground tabular-nums">
                  {t('signedProgress', {
                    signed: statusData.signedCount,
                    total: statusData.totalSigners,
                  })}
                </span>
              )}
            {isSealing && <span className="text-muted-foreground">{t('sealingHint')}</span>}
            {signedAt && (
              <span className="text-muted-foreground">
                {t('signedAtMeta', { date: f.date(vietnamToday(new Date(signedAt))) })}
              </span>
            )}
            {certificateCode && (
              <Badge
                variant="success"
                className="font-mono text-xs"
                data-testid="handover-esign-cert-badge"
              >
                {t('certificateBadge', { code: certificateCode })}
              </Badge>
            )}
            {verifyPath && (
              <a
                href={verifyPath}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
                className="inline-flex min-h-11 items-center text-xs font-medium text-primary underline underline-offset-2"
                data-testid="handover-esign-verify-link"
              >
                {t('verifyCertificateLink')}
              </a>
            )}
          </div>
        )}

        {statusData?.needsRelink && statusKey && (
          <p className="text-xs text-muted-foreground" data-testid="handover-esign-relink-hint">
            {t('needsRelinkHint', { status: t(`status.${statusKey}`) })}
          </p>
        )}

        {isArchived && (activeEnvelopeId === null || statusData?.needsRelink === true) && (
          <p className="text-xs text-muted-foreground">{t('archivedDisabledHint')}</p>
        )}

        {syncBanner && (
          <Alert className="border-success/40 bg-success/10" aria-live="polite" data-testid="handover-esign-sync-banner">
            <AlertDescription className="text-xs font-medium text-foreground">{syncBanner}</AlertDescription>
          </Alert>
        )}

        {syncMutation.error && <ErrorText>{errorMessage(syncMutation.error)}</ErrorText>}

        <div className="flex flex-wrap items-center gap-2">
          {canSendNew && (
            <Button
              type="button"
              size="sm"
              variant="default"
              className="min-h-11"
              onClick={() => setDialogOpen(true)}
              data-testid="handover-esign-send-btn"
            >
              {statusData?.needsRelink ? t('resendBtn') : t('sendBtn')}
            </Button>
          )}
          {canSync && (
            <Button
              type="button"
              size="sm"
              variant="default"
              className="min-h-11"
              loading={syncMutation.isPending}
              disabled={syncMutation.isPending}
              onClick={handleSync}
              data-testid="handover-esign-sync-btn"
            >
              {syncMutation.isPending ? t('syncingBtn') : t('syncBtn')}
            </Button>
          )}
          {activeEnvelopeId && slug && (
            <Link
              to="/$slug/sign/envelopes/$id"
              params={{ slug, id: activeEnvelopeId }}
              className={buttonVariants({ size: 'sm', variant: 'outline', className: 'min-h-11' })}
              data-testid="handover-esign-open-link"
            >
              {t('openEnvelopeLink')}
            </Link>
          )}
        </div>

        {canManage &&
          !isArchived &&
          activeEnvelopeId &&
          (statusKey === 'sent' || statusKey === 'in_progress') && (
            <ProjectEsignVyBar
              mode="unsigned_followup"
              slug={slug}
              projectId={project.id}
              packId={pack.id}
              envelopeId={activeEnvelopeId}
              testIdPrefix="handover-esign-followup-vy"
            />
          )}

        {dialogOpen && (
          <ProjectHandoverEsignDialog
            open={dialogOpen}
            onOpenChange={setDialogOpen}
            slug={slug}
            project={project}
            pack={pack}
            providerDefaultName={providerDefaultName}
            vySlot={esignVySlot}
            onLinked={() => {
              void qc.invalidateQueries({ queryKey: orpc.projects.handoverPack.key() });
            }}
          />
        )}
      </CardContent>
    </Card>
  );
}

/** Isolated Tab 1 subcomponent: holds title, Markdown summary, preview, approve, portal publish, and Print/PDF state. */
function ClientHandoverTabPanel({
  pack,
  project,
  slug,
  canManage,
  canWrite,
  emailEnabled,
  signEnabled,
  providerDefaultName,
  esignVySlot,
  livePortalLinks,
  clientVySlot,
  pendingClientDraft,
  onClearPendingClientDraft,
  initialPrintOpen = false,
  onPackUpdated,
  onApplyRetroExternal,
}: {
  pack: ProjectHandoverPack;
  project: HandoverPackDrawerProject;
  slug: string;
  canManage: boolean;
  canWrite: boolean;
  emailEnabled: boolean;
  signEnabled: boolean;
  providerDefaultName?: string | null | undefined;
  esignVySlot?: ReactNode | undefined;
  livePortalLinks: readonly ProjectPortalLinkItem[];
  clientVySlot?: HandoverPackVySlot | undefined;
  pendingClientDraft: { markdown: string; title?: string } | null;
  onClearPendingClientDraft: () => void;
  initialPrintOpen?: boolean | undefined;
  onPackUpdated: (nextPack: ProjectHandoverPack) => Promise<void>;
  onApplyRetroExternal: (draft: HandoverPackVyRetroDraft) => void;
}) {
  const t = useTranslations('projects.handoverPack');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const qc = useQueryClient();

  const titleInputId = useId();
  const summaryTextareaId = useId();
  const portalSelectId = useId();

  const initialTitle = useMemo(
    () => extractHandoverPackTitle(pack, project.name, locale),
    [pack, project.name, locale],
  );

  const [titleDraft, setTitleDraft] = useState(initialTitle);
  const [summaryDraft, setSummaryDraft] = useState(pack.clientSummaryMd);
  const [editorMode, setEditorMode] = useState<'edit' | 'preview'>('edit');
  const [printOpen, setPrintOpen] = useState(initialPrintOpen);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [requireZeroCriticalSnags, setRequireZeroCriticalSnags] = useState(true);

  const defaultPortalLinkId = useMemo(() => {
    const snapLinkId = pack.snapshot.portal.activeLinkId;
    if (snapLinkId && livePortalLinks.some((link) => link.id === snapLinkId)) {
      return snapLinkId;
    }
    return livePortalLinks[0]?.id ?? '';
  }, [pack.snapshot.portal.activeLinkId, livePortalLinks]);

  const [selectedPortalLinkId, setSelectedPortalLinkId] = useState(defaultPortalLinkId);

  // Track the last server clientSummaryMd synced into local drafts so saving Tab 2 (retro/Wiki)
  // never wipes unsaved edits in Tab 1 when pack.updatedAt advances.
  const lastSyncedClientRef = useRef({ packId: pack.id, clientSummaryMd: pack.clientSummaryMd });
  useEffect(() => {
    if (
      pack.id !== lastSyncedClientRef.current.packId ||
      pack.clientSummaryMd !== lastSyncedClientRef.current.clientSummaryMd
    ) {
      lastSyncedClientRef.current = { packId: pack.id, clientSummaryMd: pack.clientSummaryMd };
      setTitleDraft(initialTitle);
      setSummaryDraft(pack.clientSummaryMd);
    }
  }, [pack.id, pack.clientSummaryMd, initialTitle]);

  useEffect(() => {
    if (!selectedPortalLinkId || !livePortalLinks.some((l) => l.id === selectedPortalLinkId)) {
      setSelectedPortalLinkId(defaultPortalLinkId);
    }
  }, [defaultPortalLinkId, livePortalLinks, selectedPortalLinkId]);

  const isArchived = project.status === 'archived';
  const isPublished = pack.status === 'published_to_portal';
  const canEditClientSummary =
    canWrite && !isArchived && !isPublished && (pack.status !== 'approved' || canManage);
  const canEditRetro = canWrite && !isArchived;

  useEffect(() => {
    if (!pendingClientDraft) return;
    if (canEditClientSummary) {
      if (pendingClientDraft.title !== undefined && pendingClientDraft.title.trim() !== '') {
        setTitleDraft(pendingClientDraft.title.trim().slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX));
      }
      setSummaryDraft(pendingClientDraft.markdown);
      setEditorMode('edit');
    }
    onClearPendingClientDraft();
  }, [pendingClientDraft, canEditClientSummary, onClearPendingClientDraft]);

  const { effectiveSummaryForSave, isDirty } = useMemo(
    () => computeClientHandoverDraftState(pack.clientSummaryMd, initialTitle, titleDraft, summaryDraft),
    [pack.clientSummaryMd, initialTitle, titleDraft, summaryDraft],
  );

  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  const isSameGuard = (ctx: HandoverMutationContext | undefined) =>
    Boolean(
      ctx &&
        isSameOrgContext(ctx.originOrg) &&
        ctx.originProjectId === projectIdRef.current &&
        ctx.originEpoch === getCacheEpoch(qc),
    );

  const saveClientMutation = useMutation(
    orpc.projects.handoverPack.update.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        await onPackUpdated(res.pack);
        toast(t('savedClientToast'), 'success');
      },
    }),
  );

  const approveMutation = useMutation(
    orpc.projects.handoverPack.approve.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        await onPackUpdated(res.pack);
        toast(t('approvedToast'), 'success');
      },
    }),
  );

  const publishMutation = useMutation(
    orpc.projects.handoverPack.publishToPortal.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        setPublishConfirmOpen(false);
        await onPackUpdated(res.pack);
        void qc.invalidateQueries({
          queryKey: orpc.projects.portal.linkList.queryOptions({ input: { projectId: projectIdRef.current } }).queryKey,
        });
        toast(t('publishedToast'), 'success');
      },
    }),
  );

  const milestoneStats = useMemo(() => summarizeHandoverMilestones(pack.snapshot), [pack.snapshot]);
  const billed = useMemo(() => resolveHandoverBilledTotal(pack.snapshot.budget), [pack.snapshot.budget]);
  const snapshotSnags = pack.snapshot.snags ?? null;
  const openCriticalSnagCount = snapshotSnags?.openCriticalSnagCount ?? 0;
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const summaryLength = effectiveSummaryForSave.trim().length;
  const overClientSummaryMax = effectiveSummaryForSave.length > PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX;
  const overPortalLimit = summaryLength > PROJECT_PORTAL_UPDATE_BODY_MAX;
  const selectedPortalLink = livePortalLinks.find((l) => l.id === selectedPortalLinkId) ?? livePortalLinks[0] ?? null;

  const publishDisabledReason: string | null = isArchived
    ? t('publishDisabledArchived')
    : isDirty
      ? t('publishDisabledUnsaved')
      : pack.status !== 'approved'
        ? t('publishDisabledNeedApprove')
        : !selectedPortalLink
          ? t('publishDisabledNoPortalLink')
          : pack.clientSummaryMd.trim() === ''
            ? t('publishDisabledSummaryEmpty')
            : pack.clientSummaryMd.trim().length > PROJECT_PORTAL_UPDATE_BODY_MAX
              ? t('publishDisabledSummaryTooLong')
              : null;

  const approveDisabled =
    !canManage ||
    isArchived ||
    isPublished ||
    pack.status === 'approved' ||
    isDirty ||
    pack.clientSummaryMd.trim() === '' ||
    approveMutation.isPending;

  const mutationError = saveClientMutation.error ?? approveMutation.error ?? publishMutation.error;

  const handleSaveClient = () => {
    if (!canEditClientSummary || saveClientMutation.isPending || overClientSummaryMax) return;
    saveClientMutation.mutate({
      projectId: project.id,
      packId: pack.id,
      clientSummaryMd: effectiveSummaryForSave,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleApprove = () => {
    if (approveDisabled) return;
    approveMutation.mutate({
      projectId: project.id,
      packId: pack.id,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleConfirmPublish = () => {
    if (publishDisabledReason !== null || publishMutation.isPending || !selectedPortalLink) return;
    const trimmedTitle = titleDraft.trim().slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX);
    publishMutation.mutate({
      projectId: project.id,
      packId: pack.id,
      portalLinkId: selectedPortalLink.id,
      requireZeroCriticalSnags,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const vyContext: HandoverPackVySlotContext = {
    pack,
    projectId: project.id,
    canEditClientSummary,
    canEditRetro,
    onApplyClientSummary: (markdown: string, nextTitle?: string) => {
      if (!canEditClientSummary) return;
      if (nextTitle !== undefined && nextTitle.trim() !== '') {
        setTitleDraft(nextTitle.trim().slice(0, PROJECT_PORTAL_UPDATE_TITLE_MAX));
      }
      setSummaryDraft(markdown);
      setEditorMode('edit');
    },
    onApplyRetro: onApplyRetroExternal,
  };

  return (
    <div className="space-y-4" data-testid="handover-client-tab-panel">
      <p className="text-xs text-muted-foreground">{t('clientSafeNotice')}</p>

      {/* Client-safe deterministic metrics from snapshot */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="handover-client-metrics">
        <div className="rounded-lg border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">{t('metrics.milestonesLabel')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="handover-metric-milestones">
            {milestoneStats.completed}/{milestoneStats.total}
          </p>
          {milestoneStats.signed > 0 && (
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {t('metrics.milestonesSigned', { count: milestoneStats.signed })}
            </p>
          )}
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">{t('metrics.deliverablesLabel')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="handover-metric-deliverables">
            {pack.snapshot.portal.approvedDeliverableCount}/{pack.snapshot.portal.deliverableCount}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {t('metrics.deliverablesTotal', { total: pack.snapshot.portal.deliverableCount })}
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">{t('metrics.hoursLabel')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="handover-metric-hours">
            {t('metrics.hoursValue', { hours: formatDecimalHours(pack.snapshot.hours.totalLoggedHours, locale) })}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {t('metrics.hoursBillable', { hours: formatDecimalHours(pack.snapshot.hours.billableHours, locale) })}
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <p className="text-xs text-muted-foreground">{t('metrics.billedLabel')}</p>
          <p className="mt-1 text-base font-semibold text-foreground tabular-nums" data-testid="handover-metric-billed">
            {billed ? `${formatDecimalMoney(billed.amount, locale)} ${billed.currency}` : t('metrics.billedUnset')}
          </p>
          {billed && (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {billed.source === 'invoiced' ? t('metrics.billedInvoicedHint') : t('metrics.billedBillableHint')}
            </p>
          )}
        </div>
      </div>

      {openCriticalSnagCount > 0 && (
        <Alert
          className="border-destructive/40 bg-destructive/10"
          role="alert"
          data-testid="handover-critical-snags-banner"
        >
          <AlertDescription className="text-xs font-medium text-foreground">
            {t('snagReadinessBanner', {
              count: String(openCriticalSnagCount),
              unverified: String(
                Math.max(
                  openCriticalSnagCount,
                  (snapshotSnags?.openSnagCount ?? 0) + (snapshotSnags?.fixedSnagCount ?? 0),
                ),
              ),
            })}
          </AlertDescription>
        </Alert>
      )}

      {pack.snapshot.retainer?.configured && (
        <div
          className="rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs"
          data-testid="handover-retainer-strip"
        >
          <p className="font-medium text-foreground">
            {t('retainerStripTitle', { period: pack.snapshot.retainer.periodKey ?? '-' })}
          </p>
          <p className="mt-0.5 text-muted-foreground tabular-nums">
            {t('retainerStripSummary', {
              used: formatDecimalHours(pack.snapshot.retainer.usedBillableHours, locale),
              cap: pack.snapshot.retainer.effectiveCapHours
                ? formatDecimalHours(pack.snapshot.retainer.effectiveCapHours, locale)
                : '-',
              remaining: pack.snapshot.retainer.remainingHours
                ? formatDecimalHours(pack.snapshot.retainer.remainingHours, locale)
                : '0',
            })}
          </p>
        </div>
      )}

      {/* Optional Wave 31C Slice 3 @Vy extension slot */}
      {renderVySlot(clientVySlot, vyContext)}

      {isPublished && (
        <Alert data-testid="handover-published-banner">
          <AlertDescription>{t('publishedLockedNotice')}</AlertDescription>
        </Alert>
      )}

      {pack.status === 'approved' && canEditClientSummary && (
        <p className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs text-foreground">
          {t('approvedEditHint')}
        </p>
      )}

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {/* Editable title */}
      <div className="space-y-1.5">
        <Label htmlFor={titleInputId}>{t('titleLabel')}</Label>
        <Input
          id={titleInputId}
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={() => {
            if (titleDraft.trim() === '') {
              setTitleDraft(initialTitle);
            }
          }}
          placeholder={t('titlePlaceholder')}
          maxLength={PROJECT_PORTAL_UPDATE_TITLE_MAX}
          disabled={!canEditClientSummary || saveClientMutation.isPending}
          className="min-h-11"
          data-testid="handover-client-title-input"
        />
      </div>

      {/* Markdown editor with live preview */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={summaryTextareaId}>{t('summaryLabel')}</Label>
          <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/30 p-0.5">
            <Button
              type="button"
              size="sm"
              variant={editorMode === 'edit' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3 text-xs md:min-h-7"
              onClick={() => setEditorMode('edit')}
              aria-pressed={editorMode === 'edit'}
              data-testid="handover-summary-mode-edit"
            >
              {t('modeEdit')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={editorMode === 'preview' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3 text-xs md:min-h-7"
              onClick={() => setEditorMode('preview')}
              aria-pressed={editorMode === 'preview'}
              data-testid="handover-summary-mode-preview"
            >
              {t('modePreview')}
            </Button>
          </div>
        </div>

        {editorMode === 'edit' ? (
          <Textarea
            id={summaryTextareaId}
            rows={10}
            value={summaryDraft}
            onChange={(e) => setSummaryDraft(e.target.value)}
            placeholder={t('summaryPlaceholder')}
            maxLength={PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX}
            disabled={!canEditClientSummary || saveClientMutation.isPending}
            className="font-mono text-xs leading-relaxed"
            data-testid="handover-client-summary-textarea"
          />
        ) : (
          <div
            className="min-h-48 rounded-md border border-border bg-card p-4"
            data-testid="handover-client-summary-preview"
          >
            {effectiveSummaryForSave.trim() ? (
              <SafeRoadmapMarkdown markdown={effectiveSummaryForSave} />
            ) : (
              <p className="text-xs text-muted-foreground">{t('previewEmpty')}</p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className={cn('tabular-nums', overPortalLimit ? 'text-destructive' : 'text-muted-foreground')}>
            {t('summaryCharCount', { count: summaryLength, max: PROJECT_PORTAL_UPDATE_BODY_MAX })}
          </span>
          {canEditClientSummary && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-8"
              loading={saveClientMutation.isPending}
              disabled={!isDirty || overClientSummaryMax || saveClientMutation.isPending}
              onClick={handleSaveClient}
              data-testid="handover-save-client-btn"
            >
              {saveClientMutation.isPending ? t('savingBtn') : t('saveClientBtn')}
            </Button>
          )}
        </div>
        {overClientSummaryMax ? (
          <p className="text-xs text-destructive" role="alert">
            {t('summaryOverMaxLimit', { max: PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX })}
          </p>
        ) : overPortalLimit ? (
          <p className="text-xs text-destructive" role="alert">
            {t('summaryOverPortalLimit', { max: PROJECT_PORTAL_UPDATE_BODY_MAX })}
          </p>
        ) : null}
      </div>

      {/* Print/PDF & Manager Approval / Portal Publish controls */}
      <Card data-testid="handover-portal-publish-card">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('portalPublishHeading')}</h3>
            {pack.approvedAt && (
              <span className="text-xs text-muted-foreground" data-testid="handover-approved-meta">
                {pack.approvedByName
                  ? t('approvedByMeta', { name: pack.approvedByName, date: formatDay(pack.approvedAt) })
                  : t('approvedAtMeta', { date: formatDay(pack.approvedAt) })}
              </span>
            )}
          </div>

          {!isPublished && canManage && (
            <div className="space-y-2">
              {livePortalLinks.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor={portalSelectId}>{t('portalLinkLabel')}</Label>
                  <NativeSelect
                    id={portalSelectId}
                    value={selectedPortalLinkId}
                    onChange={(e) => setSelectedPortalLinkId(e.target.value)}
                    disabled={publishMutation.isPending}
                    className="w-full [&>select]:min-h-11"
                    data-testid="handover-portal-link-select"
                  >
                    {livePortalLinks.map((link) => (
                      <NativeSelectOption key={link.id} value={link.id}>
                        {link.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : (
                <p
                  className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                  data-testid="handover-no-portal-link-hint"
                >
                  {t('portalNoActiveLinkHint')}
                </p>
              )}

              <div className="space-y-1 rounded-md border border-border bg-muted/20 px-3 py-2">
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-xs font-medium text-foreground">
                  <Checkbox
                    data-testid="handover-require-zero-critical-snags-toggle"
                    checked={requireZeroCriticalSnags}
                    disabled={publishMutation.isPending}
                    onCheckedChange={(checked) => setRequireZeroCriticalSnags(checked === true)}
                  />
                  <span>{t('requireZeroCriticalSnagsLabel')}</span>
                </label>
                <p className="text-xs text-muted-foreground">{t('requireZeroCriticalSnagsHint')}</p>
              </div>
            </div>
          )}

          {isPublished && (
            <p className="text-xs font-medium text-success" data-testid="handover-published-status-text">
              {t('publishedBanner')}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isDirty}
              onClick={() => setPrintOpen(true)}
              data-testid="handover-print-pdf-btn"
            >
              <ProjectIcon name="file" className="size-4" />
              <span>{t('printPdfBtn')}</span>
            </Button>

            {canManage && !isPublished && pack.status === 'draft' && (
              <Button
                type="button"
                variant="secondary"
                className="min-h-11"
                loading={approveMutation.isPending}
                disabled={approveDisabled}
                onClick={handleApprove}
                data-testid="handover-approve-btn"
              >
                <ProjectIcon name="check" className="size-4" />
                <span>{approveMutation.isPending ? t('approvingBtn') : t('approveBtn')}</span>
              </Button>
            )}

            {canManage && !isPublished && (
              <Button
                type="button"
                className="min-h-11"
                loading={publishMutation.isPending}
                disabled={publishDisabledReason !== null || publishMutation.isPending}
                onClick={() => setPublishConfirmOpen(true)}
                data-testid="handover-publish-portal-btn"
              >
                <ProjectIcon name="externalLink" className="size-4" />
                <span>{publishMutation.isPending ? t('publishingPortalBtn') : t('publishPortalBtn')}</span>
              </Button>
            )}
          </div>

          {canManage && !isPublished && publishDisabledReason && (
            <p className="text-xs text-muted-foreground" data-testid="handover-publish-disabled-reason">
              {publishDisabledReason}
            </p>
          )}
        </CardContent>
      </Card>

      {/* Handover Acceptance eSign (Wave 34A Slice 2): strictly gated on Sign active + non-private project + manager */}
      {canManage && project.visibility !== 'private' && signEnabled && (
        <HandoverPackEsignCard
          key={`handover-esign:${slug}:${project.id}:${pack.id}`}
          pack={pack}
          project={project}
          slug={slug}
          canManage={canManage}
          isArchived={isArchived}
          providerDefaultName={providerDefaultName}
          esignVySlot={esignVySlot}
          onPackUpdated={onPackUpdated}
        />
      )}

      {/* Post-Handover Email Sequence Enrollment (Wave 33A Slice 2) */}
      {canWrite && !isArchived && emailEnabled && (
        <ProjectHandoverEmailEnrollCard
          key={`handover-email-enroll:${slug}:${project.id}`}
          projectId={project.id}
          slug={slug}
          canWrite={canWrite}
          isArchived={isArchived}
          emailEnabled={emailEnabled}
        />
      )}

      {/* Human confirmation dialog before publishing to Client Portal */}
      <Dialog open={publishConfirmOpen} onOpenChange={setPublishConfirmOpen}>
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="handover-publish-confirm-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('publishConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('publishConfirmDesc', { portal: selectedPortalLink?.label ?? '' })}
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
            {t('publishConfirmTitlePreview', {
              title: titleDraft.trim() || defaultHandoverPackTitle(pack.kind, project.name, locale),
            })}
          </div>
          {publishMutation.error && <ErrorText>{errorMessage(publishMutation.error)}</ErrorText>}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={publishMutation.isPending}
              onClick={() => setPublishConfirmOpen(false)}
              data-testid="handover-publish-cancel-btn"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              loading={publishMutation.isPending}
              disabled={publishMutation.isPending}
              onClick={handleConfirmPublish}
              data-testid="handover-publish-confirm-btn"
            >
              {t('publishConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Strictly client-safe Print / PDF dialog: always renders the saved/approved content */}
      {printOpen && (
        <HandoverPackPrintDialog
          open={printOpen}
          onOpenChange={setPrintOpen}
          packTitle={initialTitle}
          projectName={pack.snapshot.project.name || project.name}
          kind={pack.kind}
          status={pack.status}
          createdAt={pack.createdAt}
          approvedAt={pack.approvedAt}
          clientSummaryMd={pack.clientSummaryMd}
          hours={pack.snapshot.hours}
          budget={pack.snapshot.budget}
          retainer={pack.snapshot.retainer}
          milestones={pack.snapshot.milestones}
          portal={pack.snapshot.portal}
        />
      )}
    </div>
  );
}

/** Isolated structured Action Items editor inside Tab 2 so typing stays local. */
function RetroActionItemsEditor({
  items,
  disabled,
  onChange,
}: {
  items: readonly ActionItemDraftRow[];
  disabled: boolean;
  onChange: (next: ActionItemDraftRow[]) => void;
}) {
  const t = useTranslations('projects.handoverPack');
  const idPrefix = useId();
  const canAddMore = !disabled && items.length < PROJECT_HANDOVER_PACK_ACTION_ITEMS_MAX;

  const updateRow = (localId: string, patch: Partial<ActionItemDraftRow>) => {
    onChange(items.map((row) => (row.localId === localId ? { ...row, ...patch } : row)));
  };

  const removeRow = (localId: string) => {
    onChange(items.filter((row) => row.localId !== localId));
  };

  const addRow = () => {
    if (!canAddMore) return;
    onChange([
      ...items,
      {
        localId: `retro-item-${Date.now()}-${items.length}`,
        title: '',
        owner: '',
        dueOn: '',
        createSop: false,
      },
    ]);
  };

  return (
    <div className="space-y-2.5" data-testid="handover-retro-action-items">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{t('actionItemsHeading')}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 md:min-h-8"
          disabled={!canAddMore}
          onClick={addRow}
          data-testid="handover-action-add-btn"
        >
          <ProjectIcon name="plus" className="size-3.5" />
          <span>{t('actionItemAddBtn')}</span>
        </Button>
      </div>

      {items.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          {t('actionItemsEmpty')}
        </p>
      ) : (
        <ul className="space-y-2.5">
          {items.map((row, idx) => {
            const titleId = `${idPrefix}-title-${idx}`;
            const ownerId = `${idPrefix}-owner-${idx}`;
            const dueId = `${idPrefix}-due-${idx}`;
            const sopId = `${idPrefix}-sop-${idx}`;
            return (
              <li
                key={row.localId}
                className="space-y-2 rounded-lg border border-border bg-card p-3"
                data-testid={`handover-action-row-${idx}`}
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <Label htmlFor={titleId} className="text-xs">
                      {t('actionItemTitleLabel', { index: idx + 1 })}
                    </Label>
                    <Input
                      id={titleId}
                      value={row.title}
                      onChange={(e) => updateRow(row.localId, { title: e.target.value })}
                      placeholder={t('actionItemTitlePlaceholder')}
                      maxLength={PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX}
                      disabled={disabled}
                      className="min-h-11"
                      data-testid={`handover-action-title-${idx}`}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="mt-5 min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-destructive md:min-h-9 md:min-w-9"
                    aria-label={t('actionItemRemoveAria', { index: idx + 1 })}
                    disabled={disabled}
                    onClick={() => removeRow(row.localId)}
                    data-testid={`handover-action-remove-${idx}`}
                  >
                    <ProjectIcon name="trash" className="size-4" />
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={ownerId} className="text-xs">
                      {t('actionItemOwnerLabel')}
                    </Label>
                    <Input
                      id={ownerId}
                      value={row.owner}
                      onChange={(e) => updateRow(row.localId, { owner: e.target.value })}
                      placeholder={t('actionItemOwnerPlaceholder')}
                      maxLength={PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX}
                      disabled={disabled}
                      className="min-h-11"
                      data-testid={`handover-action-owner-${idx}`}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={dueId} className="text-xs">
                      {t('actionItemDueLabel')}
                    </Label>
                    <Input
                      id={dueId}
                      type="date"
                      value={row.dueOn}
                      onChange={(e) => updateRow(row.localId, { dueOn: e.target.value })}
                      disabled={disabled}
                      className="min-h-11"
                      data-testid={`handover-action-due-${idx}`}
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2 pt-0.5">
                  <Checkbox
                    id={sopId}
                    checked={row.createSop}
                    disabled={disabled}
                    onCheckedChange={(checked) => updateRow(row.localId, { createSop: checked === true })}
                    data-testid={`handover-action-sop-${idx}`}
                  />
                  <Label htmlFor={sopId} className="cursor-pointer text-xs font-normal text-muted-foreground">
                    {t('actionItemSopLabel')}
                  </Label>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Isolated Tab 2 subcomponent: internal retrospective editors, manager-only margin KPI, and 1-click Wiki save. */
function InternalRetroTabPanel({
  pack,
  project,
  slug,
  canManage,
  canWrite,
  notesEnabled,
  retroVySlot,
  pendingRetroDraft,
  onClearPendingRetroDraft,
  onPackUpdated,
  onApplyClientSummaryExternal,
}: {
  pack: ProjectHandoverPack;
  project: HandoverPackDrawerProject;
  slug: string;
  canManage: boolean;
  canWrite: boolean;
  notesEnabled: boolean;
  retroVySlot?: HandoverPackVySlot | undefined;
  pendingRetroDraft: HandoverPackVyRetroDraft | null;
  onClearPendingRetroDraft: () => void;
  onPackUpdated: (nextPack: ProjectHandoverPack) => Promise<void>;
  onApplyClientSummaryExternal: (markdown: string, title?: string) => void;
}) {
  const t = useTranslations('projects.handoverPack');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const qc = useQueryClient();

  const wentWellId = useId();
  const improveId = useId();
  const wikiTitleId = useId();
  const wikiDocKindId = useId();

  const [wentWellDraft, setWentWellDraft] = useState(pack.retroWhatWentWell);
  const [improveDraft, setImproveDraft] = useState(pack.retroWhatToImprove);
  const [actionItemsDraft, setActionItemsDraft] = useState<ActionItemDraftRow[]>(() =>
    toActionItemDraftRows(pack.retroActionItems),
  );
  const [wikiTitleDraft, setWikiTitleDraft] = useState('');
  const [wikiDocKind, setWikiDocKind] = useState<'note' | 'sop'>('note');

  const baselineActionItemsJson = useMemo(
    () => serializeActionItemsForCompare(toActionItemDraftRows(pack.retroActionItems)),
    [pack.retroActionItems],
  );
  const retroSyncKey = `${pack.retroWhatWentWell}\0${pack.retroWhatToImprove}\0${baselineActionItemsJson}`;

  // Track the last server retro payload synced into local drafts so saving Tab 1 (client summary)
  // or background refetches with identical data never wipe unsaved edits in Tab 2.
  const lastSyncedRetroRef = useRef({ packId: pack.id, retroSyncKey });
  useEffect(() => {
    if (
      pack.id !== lastSyncedRetroRef.current.packId ||
      retroSyncKey !== lastSyncedRetroRef.current.retroSyncKey
    ) {
      lastSyncedRetroRef.current = { packId: pack.id, retroSyncKey };
      setWentWellDraft(pack.retroWhatWentWell);
      setImproveDraft(pack.retroWhatToImprove);
      setActionItemsDraft(toActionItemDraftRows(pack.retroActionItems));
    }
  }, [pack.id, retroSyncKey, pack.retroWhatWentWell, pack.retroWhatToImprove, pack.retroActionItems]);

  const applyRetroDraft = (draft: HandoverPackVyRetroDraft) => {
    if (draft.retroWhatWentWell !== undefined) {
      setWentWellDraft(draft.retroWhatWentWell);
    }
    if (draft.retroWhatToImprove !== undefined) {
      setImproveDraft(draft.retroWhatToImprove);
    }
    if (draft.retroActionItems !== undefined) {
      setActionItemsDraft(
        draft.retroActionItems.map((item, idx) => ({
          localId: `vy-retro-item-${Date.now()}-${idx}`,
          title: item.title,
          owner: item.owner ?? '',
          dueOn: item.dueOn ?? '',
          createSop: Boolean(item.createSop),
        })),
      );
    }
  };

  const isArchived = project.status === 'archived';
  const canEditRetro = canWrite && !isArchived;
  const canEditClientSummary =
    canWrite && !isArchived && pack.status !== 'published_to_portal' && (pack.status !== 'approved' || canManage);

  useEffect(() => {
    if (!pendingRetroDraft) return;
    if (canEditRetro) {
      applyRetroDraft(pendingRetroDraft);
    }
    onClearPendingRetroDraft();
  }, [pendingRetroDraft, canEditRetro, onClearPendingRetroDraft]);

  const currentActionItemsJson = useMemo(
    () => serializeActionItemsForCompare(actionItemsDraft),
    [actionItemsDraft],
  );

  const isRetroDirty =
    wentWellDraft.trim() !== pack.retroWhatWentWell.trim() ||
    improveDraft.trim() !== pack.retroWhatToImprove.trim() ||
    currentActionItemsJson !== baselineActionItemsJson;

  const projectIdRef = useRef(project.id);
  projectIdRef.current = project.id;

  const isSameGuard = (ctx: HandoverMutationContext | undefined) =>
    Boolean(
      ctx &&
        isSameOrgContext(ctx.originOrg) &&
        ctx.originProjectId === projectIdRef.current &&
        ctx.originEpoch === getCacheEpoch(qc),
    );

  const saveRetroMutation = useMutation(
    orpc.projects.handoverPack.update.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        await onPackUpdated(res.pack);
      },
    }),
  );

  const saveWikiMutation = useMutation(
    orpc.projects.handoverPack.saveRetroToWiki.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        await onPackUpdated(res.pack);
        toast(t('savedWikiToast'), 'success');
      },
    }),
  );

  const handleSaveRetro = async (): Promise<boolean> => {
    if (!canEditRetro || saveRetroMutation.isPending) return false;
    const originCtx: HandoverMutationContext = {
      originOrg: captureCurrentOrg(),
      originProjectId: projectIdRef.current,
      originEpoch: getCacheEpoch(qc),
    };
    try {
      await saveRetroMutation.mutateAsync({
        projectId: originCtx.originProjectId,
        packId: pack.id,
        retroWhatWentWell: wentWellDraft.slice(0, PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX),
        retroWhatToImprove: improveDraft.slice(0, PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX),
        retroActionItems: toActionItemInputs(actionItemsDraft),
        idempotencyKey: crypto.randomUUID(),
      });
      if (!isSameGuard(originCtx)) return false;
      toast(t('savedRetroToast'), 'success');
      return true;
    } catch {
      return false;
    }
  };

  const handleSaveToWiki = async () => {
    if (!canEditRetro || !notesEnabled || saveWikiMutation.isPending || saveRetroMutation.isPending) return;
    const originCtx: HandoverMutationContext = {
      originOrg: captureCurrentOrg(),
      originProjectId: projectIdRef.current,
      originEpoch: getCacheEpoch(qc),
    };
    if (isRetroDirty) {
      const saved = await handleSaveRetro();
      if (!saved || !isSameGuard(originCtx)) return;
    }
    const trimmedTitle = wikiTitleDraft.trim().slice(0, NOTE_TITLE_MAX);
    saveWikiMutation.mutate({
      projectId: originCtx.originProjectId,
      packId: pack.id,
      docKind: wikiDocKind,
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const vyContext: HandoverPackVySlotContext = {
    pack,
    projectId: project.id,
    canEditClientSummary,
    canEditRetro,
    onApplyClientSummary: (markdown, title) => {
      if (!canEditClientSummary) return;
      onApplyClientSummaryExternal(markdown, title);
    },
    onApplyRetro: (draft) => {
      if (!canEditRetro) return;
      applyRetroDraft(draft);
    },
  };

  const mutationError = saveRetroMutation.error ?? saveWikiMutation.error;
  const showInternalMargin = canManage && pack.snapshot.internalMargin !== null;

  return (
    <div className="space-y-4" data-testid="handover-retro-tab-panel">
      {/* Manager-only internal margin KPI card: never rendered for non-managers, Print/PDF, or Client Portal */}
      {showInternalMargin && pack.snapshot.internalMargin && (
        <InternalMarginKpiCard margin={pack.snapshot.internalMargin} locale={locale} />
      )}

      {/* Optional Wave 31C Slice 3 @Vy extension slot */}
      {renderVySlot(retroVySlot, vyContext)}

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      <div className="space-y-1.5">
        <Label htmlFor={wentWellId}>{t('retroWentWellLabel')}</Label>
        <Textarea
          id={wentWellId}
          rows={4}
          value={wentWellDraft}
          onChange={(e) => setWentWellDraft(e.target.value)}
          placeholder={t('retroWentWellPlaceholder')}
          maxLength={PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX}
          disabled={!canEditRetro || saveRetroMutation.isPending}
          data-testid="handover-retro-went-well"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={improveId}>{t('retroImproveLabel')}</Label>
        <Textarea
          id={improveId}
          rows={4}
          value={improveDraft}
          onChange={(e) => setImproveDraft(e.target.value)}
          placeholder={t('retroImprovePlaceholder')}
          maxLength={PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX}
          disabled={!canEditRetro || saveRetroMutation.isPending}
          data-testid="handover-retro-improve"
        />
      </div>

      <RetroActionItemsEditor
        items={actionItemsDraft}
        disabled={!canEditRetro || saveRetroMutation.isPending}
        onChange={setActionItemsDraft}
      />

      {canEditRetro && (
        <div className="flex justify-end">
          <Button
            type="button"
            variant="secondary"
            className="min-h-11 md:min-h-9"
            loading={saveRetroMutation.isPending}
            disabled={!isRetroDirty || saveRetroMutation.isPending}
            onClick={() => void handleSaveRetro()}
            data-testid="handover-save-retro-btn"
          >
            {saveRetroMutation.isPending ? t('savingBtn') : t('saveRetroBtn')}
          </Button>
        </div>
      )}

      {/* 1-click Save to Project Wiki */}
      <Card data-testid="handover-wiki-save-card">
        <CardContent className="space-y-3 p-4">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">{t('wikiSectionTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('wikiSectionHint')}</p>
          </div>

          {!notesEnabled ? (
            <p className="text-xs text-muted-foreground" data-testid="handover-wiki-module-off-hint">
              {t('wikiModuleOffHint')}
            </p>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={wikiTitleId} className="text-xs">
                    {t('wikiTitleLabel')}
                  </Label>
                  <Input
                    id={wikiTitleId}
                    value={wikiTitleDraft}
                    onChange={(e) => setWikiTitleDraft(e.target.value)}
                    placeholder={t('wikiTitlePlaceholder')}
                    maxLength={NOTE_TITLE_MAX}
                    disabled={!canEditRetro || saveWikiMutation.isPending}
                    className="min-h-11"
                    data-testid="handover-wiki-title-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={wikiDocKindId} className="text-xs">
                    {t('wikiDocKindLabel')}
                  </Label>
                  <NativeSelect
                    id={wikiDocKindId}
                    value={wikiDocKind}
                    onChange={(e) => setWikiDocKind(e.target.value === 'sop' ? 'sop' : 'note')}
                    disabled={!canEditRetro || saveWikiMutation.isPending}
                    className="w-full [&>select]:min-h-11"
                    data-testid="handover-wiki-dockind-select"
                  >
                    <NativeSelectOption value="note">{t('wikiDocKinds.note')}</NativeSelectOption>
                    <NativeSelectOption value="sop">{t('wikiDocKinds.sop')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                {canEditRetro && (
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={saveWikiMutation.isPending}
                    disabled={saveWikiMutation.isPending || saveRetroMutation.isPending}
                    onClick={() => void handleSaveToWiki()}
                    data-testid="handover-save-wiki-btn"
                  >
                    <ProjectIcon name="file" className="size-4" />
                    <span>{saveWikiMutation.isPending ? t('savingWikiBtn') : t('saveWikiBtn')}</span>
                  </Button>
                )}

                {pack.savedWikiNoteId !== null ? (
                  <Link
                    to="/$slug/notes"
                    params={{ slug }}
                    search={{ note: pack.savedWikiNoteId }}
                    className="inline-flex min-h-11 items-center gap-1.5 text-xs font-medium text-primary underline underline-offset-4 hover:opacity-80"
                    data-testid="handover-saved-wiki-link"
                  >
                    <ProjectIcon name="externalLink" className="size-3.5" />
                    <span>{t('savedWikiLink')}</span>
                  </Link>
                ) : (
                  <span className="text-xs text-muted-foreground" data-testid="handover-saved-wiki-unavailable">
                    {t('savedWikiUnavailableHint')}
                  </span>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function ProjectHandoverPackDrawerContent({
  onOpenChange,
  project,
  slug,
  clientVySlot,
  retroVySlot,
  initialListData,
  initialPortalLinks,
  initialTab = 'client',
  initialPrintOpen = false,
  notesEnabled,
  emailEnabled,
  signEnabled,
  providerDefaultName,
  esignVySlot,
  onUpdated,
}: Omit<ProjectHandoverPackDrawerProps, 'open'>) {
  const t = useTranslations('projects.handoverPack');
  const tc = useTranslations('common');
  const f = useFormat();
  const qc = useQueryClient();

  const kindSelectId = useId();
  const packSelectId = useId();

  const contextKey = `${slug}:${project.id}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  const listQueryOptions = orpc.projects.handoverPack.list.queryOptions({
    input: { projectId: project.id },
  });

  const listQuery = useQuery({
    ...listQueryOptions,
    enabled: initialListData === undefined,
    retry: false,
  });

  const portalQuery = useQuery({
    ...orpc.projects.portal.linkList.queryOptions({ input: { projectId: project.id } }),
    enabled: initialPortalLinks === undefined,
    retry: false,
  });

  const listData = initialListData ?? listQuery.data;
  const packs = listData?.packs ?? [];
  const effectiveCanManage = listData?.canManage ?? project.canManage;
  const effectiveCanWrite = project.canWrite;
  const effectiveNotesEnabled = notesEnabled ?? notesInstalled();
  const autoEmailEnabled = useEmailAppEnabled(
    emailEnabled === undefined && effectiveCanWrite && project.status !== 'archived',
  );
  const effectiveEmailEnabled = emailEnabled ?? autoEmailEnabled;
  const autoSignEnabled = useCrossAppModuleEnabled(
    'sign',
    signEnabled === undefined && effectiveCanManage && project.visibility !== 'private',
  );
  const effectiveSignEnabled = signEnabled ?? autoSignEnabled;

  const portalLinks = initialPortalLinks ?? portalQuery.data?.links ?? [];
  const livePortalLinks = useMemo(
    () => portalLinks.filter((link) => link.state === 'live'),
    [portalLinks],
  );

  const [selectedPackId, setSelectedPackId] = useState<string | null>(null);
  const [draftKind, setDraftKind] = useState<ProjectHandoverPackKind>('completion');
  const [activeTab, setActiveTab] = useState<'client' | 'retro'>(initialTab);
  const [pendingClientDraft, setPendingClientDraft] = useState<{ markdown: string; title?: string } | null>(null);
  const [pendingRetroDraft, setPendingRetroDraft] = useState<HandoverPackVyRetroDraft | null>(null);

  useEffect(() => {
    setSelectedPackId(null);
    setActiveTab(initialTab);
    setPendingClientDraft(null);
    setPendingRetroDraft(null);
  }, [project.id, slug, initialTab]);

  const activePack = useMemo(
    () => packs.find((item) => item.id === selectedPackId) ?? packs[0] ?? null,
    [packs, selectedPackId],
  );

  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const handlePackUpdated = async (nextPack: ProjectHandoverPack) => {
    qc.setQueryData<ProjectHandoverPackListResult>(listQueryOptions.queryKey, (prev) => {
      if (!prev) {
        return { projectId: project.id, canManage: effectiveCanManage, packs: [nextPack] };
      }
      const exists = prev.packs.some((p) => p.id === nextPack.id);
      return {
        ...prev,
        packs: exists
          ? prev.packs.map((p) => (p.id === nextPack.id ? nextPack : p))
          : [nextPack, ...prev.packs],
      };
    });
    setSelectedPackId(nextPack.id);
    await Promise.all([
      qc.invalidateQueries({ queryKey: listQueryOptions.queryKey }),
      onUpdated ? Promise.resolve(onUpdated()) : Promise.resolve(),
    ]);
  };

  const generateDraftMutation = useMutation(
    orpc.projects.handoverPack.generateDraft.mutationOptions({
      onMutate: (): HandoverMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: project.id,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: async (res, _vars, ctx) => {
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originEpoch !== getCacheEpoch(qc) ||
          contextRef.current !== `${slug}:${ctx.originProjectId}`
        ) {
          return;
        }
        await handlePackUpdated(res.pack);
        setActiveTab('client');
        toast(t('draftGeneratedToast'), 'success');
      },
    }),
  );

  const isArchived = project.status === 'archived';
  const canGenerate = effectiveCanWrite && !isArchived && !generateDraftMutation.isPending;

  const resolvedClientVySlot: HandoverPackVySlot =
    clientVySlot !== undefined
      ? clientVySlot
      : (ctx) => (
          <ProjectHandoverVyBar
            mode="client"
            projectId={ctx.projectId}
            packId={ctx.pack.id}
            slug={slug}
            disabled={!ctx.canEditClientSummary}
            onApplyClientSummary={(payload) => ctx.onApplyClientSummary(payload.clientSummaryMd)}
          />
        );

  const resolvedRetroVySlot: HandoverPackVySlot =
    retroVySlot !== undefined
      ? retroVySlot
      : (ctx) => (
          <ProjectHandoverVyBar
            mode="retro"
            projectId={ctx.projectId}
            packId={ctx.pack.id}
            slug={slug}
            disabled={!ctx.canEditRetro}
            onApplyRetrospective={(payload) => ctx.onApplyRetro(payload)}
          />
        );

  const handleGenerateDraft = () => {
    if (!canGenerate) return;
    generateDraftMutation.mutate({
      projectId: project.id,
      kind: draftKind,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Sheet open={true} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={tc('close')}
        className="sm:max-w-3xl"
        data-testid="project-handover-pack-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{t('drawerTitle')}</SheetTitle>
            {activePack && (
              <Badge
                variant={PACK_STATUS_BADGE_VARIANT[activePack.status]}
                data-testid="handover-pack-status-badge"
              >
                {t(`status.${activePack.status}`)}
              </Badge>
            )}
          </div>
          <SheetDescription>
            {project.name} · {t('drawerDesc')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4 p-4">
          {!effectiveCanWrite && (
            <Alert>
              <AlertDescription>{t('readOnlyNotice')}</AlertDescription>
            </Alert>
          )}

          {/* Top toolbar: kind selector, 1-click Generate Draft, and pack switcher */}
          <div
            className="flex flex-wrap items-end gap-2.5 rounded-lg border border-border bg-muted/20 p-3"
            data-testid="handover-pack-toolbar"
          >
            {effectiveCanWrite && !isArchived && (
              <>
                <div className="min-w-44 flex-1 space-y-1">
                  <Label htmlFor={kindSelectId} className="text-xs">
                    {t('kindLabel')}
                  </Label>
                  <NativeSelect
                    id={kindSelectId}
                    value={draftKind}
                    onChange={(e) =>
                      setDraftKind(e.target.value === 'retainer_end' ? 'retainer_end' : 'completion')
                    }
                    disabled={generateDraftMutation.isPending}
                    className="w-full [&>select]:min-h-11"
                    data-testid="handover-draft-kind-select"
                  >
                    <NativeSelectOption value="completion">{t('kinds.completion')}</NativeSelectOption>
                    <NativeSelectOption value="retainer_end">{t('kinds.retainer_end')}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <Button
                  type="button"
                  className="min-h-11"
                  loading={generateDraftMutation.isPending}
                  disabled={!canGenerate}
                  onClick={handleGenerateDraft}
                  data-testid="handover-generate-draft-btn"
                >
                  <ProjectIcon name="plus" className="size-4" />
                  <span>
                    {generateDraftMutation.isPending ? t('generatingDraftBtn') : t('generateDraftBtn')}
                  </span>
                </Button>
              </>
            )}

            {packs.length > 1 && activePack && (
              <div className="w-full space-y-1 pt-1">
                <Label htmlFor={packSelectId} className="text-xs">
                  {t('packSelectorLabel')}
                </Label>
                <NativeSelect
                  id={packSelectId}
                  value={activePack.id}
                  onChange={(e) => setSelectedPackId(e.target.value)}
                  className="w-full [&>select]:min-h-11"
                  data-testid="handover-pack-switcher"
                >
                  {packs.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {t('packOptionLabel', {
                        kind: t(`kinds.${item.kind}`),
                        status: t(`status.${item.status}`),
                        date: formatDay(item.createdAt),
                      })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
          </div>

          {generateDraftMutation.error && <ErrorText>{errorMessage(generateDraftMutation.error)}</ErrorText>}
          {listQuery.error && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}

          {initialListData === undefined && listQuery.isPending ? (
            <ListSkeleton rows={4} />
          ) : listQuery.error ? null : !activePack ? (
            <div className="space-y-3 py-4" data-testid="handover-pack-empty">
              <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
            </div>
          ) : (
            <Tabs
              value={activeTab}
              onValueChange={(next) => setActiveTab(next === 'retro' ? 'retro' : 'client')}
              className="space-y-4"
            >
              <TabsList aria-label={t('tabsAria')} className="w-full">
                <TabsTrigger value="client" className="min-h-11 md:min-h-0" data-testid="handover-tab-client">
                  {t('tabClient')}
                </TabsTrigger>
                <TabsTrigger value="retro" className="min-h-11 md:min-h-0" data-testid="handover-tab-retro">
                  {t('tabRetro')}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="client" keepMounted>
                <ClientHandoverTabPanel
                  key={activePack.id}
                  pack={activePack}
                  project={project}
                  slug={slug}
                  canManage={effectiveCanManage}
                  canWrite={effectiveCanWrite}
                  emailEnabled={effectiveEmailEnabled}
                  signEnabled={effectiveSignEnabled}
                  providerDefaultName={providerDefaultName}
                  esignVySlot={esignVySlot}
                  livePortalLinks={livePortalLinks}
                  clientVySlot={resolvedClientVySlot}
                  pendingClientDraft={pendingClientDraft}
                  onClearPendingClientDraft={() => setPendingClientDraft(null)}
                  initialPrintOpen={initialPrintOpen}
                  onPackUpdated={handlePackUpdated}
                  onApplyRetroExternal={(draft) => {
                    setPendingRetroDraft(draft);
                    setActiveTab('retro');
                  }}
                />
              </TabsContent>

              <TabsContent value="retro" keepMounted>
                <InternalRetroTabPanel
                  key={activePack.id}
                  pack={activePack}
                  project={project}
                  slug={slug}
                  canManage={effectiveCanManage}
                  canWrite={effectiveCanWrite}
                  notesEnabled={effectiveNotesEnabled}
                  retroVySlot={resolvedRetroVySlot}
                  pendingRetroDraft={pendingRetroDraft}
                  onClearPendingRetroDraft={() => setPendingRetroDraft(null)}
                  onPackUpdated={handlePackUpdated}
                  onApplyClientSummaryExternal={(markdown, title) => {
                    setPendingClientDraft({ markdown, ...(title !== undefined ? { title } : {}) });
                    setActiveTab('client');
                  }}
                />
              </TabsContent>
            </Tabs>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/**
 * Lazy-mounted entry component: runs zero RPC queries until `open === true`.
 */
export function ProjectHandoverPackDrawer({
  open,
  ...rest
}: ProjectHandoverPackDrawerProps) {
  if (!open) return null;
  return <ProjectHandoverPackDrawerContent {...rest} />;
}
