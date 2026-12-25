// SPDX-License-Identifier: AGPL-3.0-only
// Weekly Meetings Executive Digest panel (Initiative 4L-2, #13008):
// computes Vietnam UTC+7 Mon-Sun Week-over-Week deltas and Customer/Deal/Project highlights
// strictly from already-fetched dashboard queries (zero extra mount RPCs), adds an explicit
// click-only opt-in 5+1 highlights loader, and offers 3-format scrubbed exports (Zalo/Email copy,
// Markdown .md download, and CSP-safe XSS-escaped A4 PDF print HTML). 100% functional with AI off.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import type {
  DecisionRegister,
  HighlightReelItem,
  LoadWeek,
  MeetingListItem,
  OpenActionItemsResponse,
  TrackerWeek,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage, orpc } from '../lib/api.ts';
import { subscribeCeremonySignedOut } from '../lib/ceremony-boot.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  buildWeeklyDigestPrintHtml,
  computeWeeklyExecutiveDigest,
  downloadTextFile,
  formatCompactDuration,
  formatSignedDelta,
  formatWeeklyDigestMarkdown,
  formatWeeklyDigestZaloText,
  openPrintableHtmlDocument,
  resolveWeeklyLocale,
  weeklyDigestFilename,
  type WeeklyEntityHighlight,
  type WeeklyScorecardLocale,
} from '../lib/meeting-weekly-scorecard.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

export interface MeetingWeeklyDigestPanelProps {
  readonly slug: string;
  readonly meetings?: readonly MeetingListItem[] | undefined;
  readonly decisions?: DecisionRegister | undefined;
  readonly openActions?: OpenActionItemsResponse | undefined;
  readonly trackerWeek?: TrackerWeek | undefined;
  readonly loadWeek?: LoadWeek | undefined;
  readonly disabled?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

interface DigestUiCopy {
  readonly title: string;
  readonly subtitle: (thisStart: string, thisEnd: string, lastStart: string, lastEnd: string) => string;
  readonly aiOffBadge: string;
  readonly copyZaloButton: string;
  readonly copiedZaloButton: string;
  readonly downloadMdButton: string;
  readonly exportPdfButton: string;
  readonly loadHighlightsButton: string;
  readonly loadingHighlightsButton: string;
  readonly reloadHighlightsButton: string;
  readonly statusCopiedZalo: string;
  readonly statusCopyFailed: string;
  readonly statusDownloadedMd: string;
  readonly statusDownloadFailed: string;
  readonly statusOpenedPdf: string;
  readonly statusFallbackPdfHtml: string;
  readonly statusExportPdfFailed: string;
  readonly kpiMeetings: string;
  readonly kpiMeetingsSub: (lastWeek: number, durationThis: string, durationDelta: string) => string;
  readonly kpiDecisions: string;
  readonly kpiDecisionsSub: (lastWeek: number) => string;
  readonly kpiActions: string;
  readonly kpiActionsSub: (overdue: number, dueWeek: number, unassigned: number) => string;
  readonly kpiLinkage: string;
  readonly kpiLinkageSub: (count: number, total: number, lastPct: number) => string;
  readonly kpiTranscript: string;
  readonly kpiTranscriptSub: (count: number, total: number, lastPct: number) => string;
  readonly unavailable: string;
  readonly entitiesTitle: string;
  readonly entitiesDesc: string;
  readonly entitiesEmpty: string;
  readonly kindDeal: string;
  readonly kindParty: string;
  readonly kindProject: string;
  readonly entityMeta: (meetings: number, decisions: number, open: number) => string;
  readonly entityOverdue: (count: number) => string;
  readonly highlightsTitle: string;
  readonly highlightsHint: string;
  readonly highlightsEmptyThisWeek: string;
  readonly highlightsLoadedSummary: (count: number) => string;
  readonly highlightsTruncatedNote: string;
  readonly highlightsLoadError: (msg: string) => string;
  readonly deltaVsLastWeek: (signed: string) => string;
  readonly loadOwnerNote: (personDuration: string, meetings: number, trimCount: number) => string;
}

const DIGEST_UI_COPY: Record<WeeklyScorecardLocale, DigestUiCopy> = {
  vi: {
    title: 'Bản tin điều hành tuần (So sánh tuần này vs tuần trước)',
    subtitle: (thisStart, thisEnd, lastStart, lastEnd) =>
      `Tuần này (Thứ Hai - Chủ Nhật, UTC+7): ${thisStart} đến ${thisEnd} | So với tuần trước: ${lastStart} đến ${lastEnd}.`,
    aiOffBadge: 'Chạy 100% không cần AI',
    copyZaloButton: 'Sao chép Zalo / Email',
    copiedZaloButton: 'Đã sao chép',
    downloadMdButton: 'Tải Markdown (.md)',
    exportPdfButton: 'In / Xuất PDF A4',
    loadHighlightsButton: 'Tải điểm nhấn 5+1 tuần này',
    loadingHighlightsButton: 'Đang tải điểm nhấn...',
    reloadHighlightsButton: 'Tải lại điểm nhấn 5+1',
    statusCopiedZalo: 'Đã sao chép bản tin tuần đã ẩn thông tin nhạy cảm cho Zalo / Email.',
    statusCopyFailed: 'Không thể sao chép bản tin tuần. Vui lòng thử lại.',
    statusDownloadedMd: 'Đã tải tệp Markdown (.md) bản tin tuần đã ẩn thông tin nhạy cảm.',
    statusDownloadFailed: 'Không thể tải tệp Markdown trên trình duyệt hiện tại.',
    statusOpenedPdf: 'Đã mở bản in A4 an toàn trong thẻ mới. Chọn Lưu dưới dạng PDF để xuất.',
    statusFallbackPdfHtml: 'Trình duyệt chặn mở thẻ mới; đã tải tệp HTML A4 ngoại tuyến để mở và in PDF.',
    statusExportPdfFailed: 'Không thể xuất bản in A4 lúc này.',
    kpiMeetings: 'Cuộc họp tuần này',
    kpiMeetingsSub: (lastWeek, durationThis, durationDelta) =>
      `Tuần trước: ${lastWeek} | Thời lượng: ${durationThis} (${durationDelta})`,
    kpiDecisions: 'Quyết định đã công bố',
    kpiDecisionsSub: (lastWeek) => `Tuần trước: ${lastWeek} quyết định`,
    kpiActions: 'Việc sau họp đang mở',
    kpiActionsSub: (overdue, dueWeek, unassigned) =>
      `${overdue} quá hạn, ${dueWeek} đến hạn tuần này, ${unassigned} chưa gán`,
    kpiLinkage: 'Gắn CRM / Dự án',
    kpiLinkageSub: (count, total, lastPct) => `${count}/${total} cuộc họp tuần này (tuần trước: ${lastPct}%)`,
    kpiTranscript: 'Độ phủ bản gỡ băng',
    kpiTranscriptSub: (count, total, lastPct) => `${count}/${total} cuộc họp tuần này (tuần trước: ${lastPct}%)`,
    unavailable: 'Chưa khả dụng',
    entitiesTitle: 'Điểm nhấn theo Khách hàng / Cơ hội / Dự án tuần này',
    entitiesDesc: 'Tổng hợp cuộc họp, quyết định đã công bố và việc mở/quá hạn theo tên hiển thị (không lộ mã định danh).',
    entitiesEmpty: 'Chưa có cuộc họp hay đầu việc nào gắn Khách hàng, Cơ hội hoặc Dự án trong tuần này.',
    kindDeal: 'Cơ hội',
    kindParty: 'Khách hàng',
    kindProject: 'Dự án',
    entityMeta: (meetings, decisions, open) => `${meetings} cuộc họp, ${decisions} quyết định, ${open} việc mở`,
    entityOverdue: (count) => `${count} quá hạn`,
    highlightsTitle: 'Điểm nhấn 5+1 tuần này (tải theo yêu cầu)',
    highlightsHint: 'Bấm nút bên trên để tải các đoạn điểm nhấn đã đánh dấu trong tuần hiện tại và đưa vào bản xuất.',
    highlightsEmptyThisWeek: 'Chưa có đoạn điểm nhấn 5+1 nào được đánh dấu trong tuần này.',
    highlightsLoadedSummary: (count) => `Đã nạp ${count} điểm nhấn trong tuần này (đã tự đưa vào Zalo, Markdown và PDF A4).`,
    highlightsTruncatedNote: 'Danh sách nguồn chạm giới hạn 50 đoạn gần nhất nên chỉ hiển thị các đoạn thuộc tuần này trong lát cắt đó.',
    highlightsLoadError: (msg) => `Không thể tải điểm nhấn 5+1 tuần này: ${msg}`,
    deltaVsLastWeek: (signed) => `${signed} so với tuần trước`,
    loadOwnerNote: (personDuration, meetings, trimCount) =>
      `Tải họp đội ngũ (Chủ sở hữu/Quản trị): ${personDuration} nhân sự qua ${meetings} cuộc họp, ${trimCount} chuỗi họp cần rà soát tinh gọn.`,
  },
  en: {
    title: 'Weekly Executive Digest (This Week vs Last Week)',
    subtitle: (thisStart, thisEnd, lastStart, lastEnd) =>
      `This week (Mon-Sun, UTC+7): ${thisStart} to ${thisEnd} | vs Last week: ${lastStart} to ${lastEnd}.`,
    aiOffBadge: 'Works 100% with AI off',
    copyZaloButton: 'Copy Zalo / Email',
    copiedZaloButton: 'Copied',
    downloadMdButton: 'Download Markdown (.md)',
    exportPdfButton: 'Print / Export A4 PDF',
    loadHighlightsButton: 'Load this week 5+1 highlights',
    loadingHighlightsButton: 'Loading highlights...',
    reloadHighlightsButton: 'Reload 5+1 highlights',
    statusCopiedZalo: 'Copied scrubbed weekly digest for Zalo / Email.',
    statusCopyFailed: 'Could not copy weekly digest. Please try again.',
    statusDownloadedMd: 'Downloaded scrubbed Markdown (.md) weekly digest.',
    statusDownloadFailed: 'Could not download Markdown file in this browser.',
    statusOpenedPdf: 'Opened CSP-safe A4 print view in a new tab. Choose Save as PDF.',
    statusFallbackPdfHtml: 'Popup blocked; downloaded offline A4 HTML file for PDF printing.',
    statusExportPdfFailed: 'Could not export A4 print view right now.',
    kpiMeetings: 'Meetings this week',
    kpiMeetingsSub: (lastWeek, durationThis, durationDelta) =>
      `Last week: ${lastWeek} | Duration: ${durationThis} (${durationDelta})`,
    kpiDecisions: 'Published decisions',
    kpiDecisionsSub: (lastWeek) => `Last week: ${lastWeek} decisions`,
    kpiActions: 'Open action items',
    kpiActionsSub: (overdue, dueWeek, unassigned) =>
      `${overdue} overdue, ${dueWeek} due this week, ${unassigned} unassigned`,
    kpiLinkage: 'CRM / Project linkage',
    kpiLinkageSub: (count, total, lastPct) => `${count}/${total} this week (last week: ${lastPct}%)`,
    kpiTranscript: 'Transcript coverage',
    kpiTranscriptSub: (count, total, lastPct) => `${count}/${total} this week (last week: ${lastPct}%)`,
    unavailable: 'Unavailable',
    entitiesTitle: 'Customer / Deal / Project Weekly Highlights',
    entitiesDesc: 'Meetings, published decisions, and open or overdue actions grouped by human display names only.',
    entitiesEmpty: 'No meetings or open actions linked to a Customer, Deal, or Project this week.',
    kindDeal: 'Deal',
    kindParty: 'Customer',
    kindProject: 'Project',
    entityMeta: (meetings, decisions, open) => `${meetings} meetings, ${decisions} decisions, ${open} open`,
    entityOverdue: (count) => `${count} overdue`,
    highlightsTitle: 'This week 5+1 highlights (opt-in)',
    highlightsHint: 'Click the button above to load marked highlights from this week and include them in exports.',
    highlightsEmptyThisWeek: 'No 5+1 highlights marked in meetings held this week.',
    highlightsLoadedSummary: (count) => `Loaded ${count} highlights from this week (included in Zalo, Markdown, and A4 PDF exports).`,
    highlightsTruncatedNote: 'Highlight reel fetch reached the 50-item cap; showing matches within that window.',
    highlightsLoadError: (msg) => `Could not load this week highlights: ${msg}`,
    deltaVsLastWeek: (signed) => `${signed} vs last week`,
    loadOwnerNote: (personDuration, meetings, trimCount) =>
      `Team meeting load (Owner/Admin): ${personDuration} person-time across ${meetings} meetings, ${trimCount} recurring series flagged.`,
  },
};

function deltaBadgeVariant(delta: number): 'success' | 'warning' | 'secondary' {
  if (delta > 0) return 'success';
  if (delta < 0) return 'warning';
  return 'secondary';
}

function EntityDeepLink({
  slug,
  item,
}: {
  readonly slug: string;
  readonly item: WeeklyEntityHighlight;
}) {
  const linkClass = `inline-flex items-center font-medium text-link underline ${PHONE_TARGET}`;
  if (item.kind === 'deal') {
    return (
      <Link
        to="/$slug/deals/$dealId"
        params={{ slug, dealId: item.id }}
        className={linkClass}
        data-testid={`weekly-entity-link-deal-${item.id}`}
      >
        {item.displayName}
      </Link>
    );
  }
  if (item.kind === 'party') {
    return (
      <Link
        to="/$slug/contacts/$contactId"
        params={{ slug, contactId: item.id }}
        className={linkClass}
        data-testid={`weekly-entity-link-party-${item.id}`}
      >
        {item.displayName}
      </Link>
    );
  }
  return (
    <Link
      to="/$slug/projects/$id"
      params={{ slug, id: item.id }}
      className={linkClass}
      data-testid={`weekly-entity-link-project-${item.id}`}
    >
      {item.displayName}
    </Link>
  );
}

export function MeetingWeeklyDigestPanel({
  slug,
  meetings,
  decisions,
  openActions,
  trackerWeek,
  loadWeek,
  disabled = false,
  nowMs,
}: MeetingWeeklyDigestPanelProps) {
  const locale = resolveWeeklyLocale(useLocale());
  const copy = DIGEST_UI_COPY[locale];
  const headingId = useId();

  const [loadedHighlights, setLoadedHighlights] = useState<readonly HighlightReelItem[] | null>(null);
  const [highlightsTruncated, setHighlightsTruncated] = useState(false);
  const [highlightsLoading, setHighlightsLoading] = useState(false);
  const [highlightsError, setHighlightsError] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<{ text: string; isError: boolean } | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const { state: copyState, run: runCopy, reset: resetCopy } = useCopyFeedback(copyInsightsText);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Wipe opt-in highlights and feedback on org slug switch or sign-out.
  useEffect(() => {
    requestSeqRef.current += 1;
    setLoadedHighlights(null);
    setHighlightsTruncated(false);
    setHighlightsLoading(false);
    setHighlightsError(null);
    setExportStatus(null);
    resetCopy();
  }, [slug, resetCopy]);

  useEffect(() => {
    return subscribeCeremonySignedOut(() => {
      requestSeqRef.current += 1;
      setLoadedHighlights(null);
      setHighlightsTruncated(false);
      setHighlightsLoading(false);
      setHighlightsError(null);
      setExportStatus(null);
      resetCopy();
    });
  }, [resetCopy]);

  const model = useMemo(
    () =>
      computeWeeklyExecutiveDigest({
        meetings,
        decisions,
        openActions,
        trackerWeek,
        loadWeek,
        highlights: loadedHighlights ?? undefined,
        nowMs,
        locale,
      }),
    [meetings, decisions, openActions, trackerWeek, loadWeek, loadedHighlights, nowMs, locale],
  );

  const handleLoadHighlights = useCallback(async () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setHighlightsLoading(true);
    setHighlightsError(null);
    try {
      const reel = await orpc.meetings.highlight.listReel.call({ limit: 50 });
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setLoadedHighlights(Array.isArray(reel?.items) ? reel.items : []);
      setHighlightsTruncated(reel?.truncated === true);
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setHighlightsError(errorMessage(err));
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setHighlightsLoading(false);
      }
    }
  }, []);

  const handleCopyZalo = () => {
    const text = formatWeeklyDigestZaloText(model);
    if (text === '') return;
    setExportStatus(null);
    runCopy(text);
  };

  const handleDownloadMd = () => {
    resetCopy();
    const md = formatWeeklyDigestMarkdown(model);
    const filename = weeklyDigestFilename(model.bounds.thisWeekStart, 'md');
    const ok = downloadTextFile(md, filename, 'text/markdown;charset=utf-8');
    setExportStatus({
      text: ok ? copy.statusDownloadedMd : copy.statusDownloadFailed,
      isError: !ok,
    });
  };

  const handleExportPdf = () => {
    resetCopy();
    const html = buildWeeklyDigestPrintHtml(model);
    const filename = weeklyDigestFilename(model.bounds.thisWeekStart, 'html');
    const result = openPrintableHtmlDocument(html, filename);
    if (result === 'opened') {
      setExportStatus({ text: copy.statusOpenedPdf, isError: false });
    } else if (result === 'downloaded') {
      setExportStatus({ text: copy.statusFallbackPdfHtml, isError: false });
    } else {
      setExportStatus({ text: copy.statusExportPdfFailed, isError: true });
    }
  };

  const liveStatusText =
    copyState === 'copied'
      ? copy.statusCopiedZalo
      : copyState === 'failed'
        ? copy.statusCopyFailed
        : (exportStatus?.text ?? null);
  const liveStatusIsError = copyState === 'failed' || exportStatus?.isError === true;

  const durationThisStr = formatCompactDuration(model.durationMinutes.thisWeek, locale);
  const durationDeltaStr = formatSignedDelta(
    model.durationMinutes.delta,
    locale === 'en' ? 'm' : ' phút',
  );

  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      data-testid="weekly-executive-digest-panel"
    >
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle id={headingId} role="heading" aria-level={2} className="text-base font-medium">
                {copy.title}
              </CardTitle>
              <Badge variant="secondary">{copy.aiOffBadge}</Badge>
            </div>
            <CardDescription className="text-xs text-muted-foreground">
              {copy.subtitle(
                model.bounds.thisWeekStart,
                model.bounds.thisWeekEnd,
                model.bounds.lastWeekStart,
                model.bounds.lastWeekEnd,
              )}
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={disabled || !model.meetingsAvailable}
              onClick={handleCopyZalo}
              data-testid="weekly-digest-copy-zalo"
            >
              {copyState === 'copied' ? copy.copiedZaloButton : copy.copyZaloButton}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={disabled || !model.meetingsAvailable}
              onClick={handleDownloadMd}
              data-testid="weekly-digest-download-md"
            >
              {copy.downloadMdButton}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              className={PHONE_TARGET}
              disabled={disabled || !model.meetingsAvailable}
              onClick={handleExportPdf}
              data-testid="weekly-digest-export-pdf"
            >
              {copy.exportPdfButton}
            </Button>
          </div>
        </div>

        <div
          role="status"
          aria-live="polite"
          className={
            liveStatusIsError
              ? 'text-xs text-destructive empty:hidden'
              : 'text-xs text-muted-foreground empty:hidden'
          }
          data-testid="weekly-digest-export-status"
        >
          {liveStatusText}
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {/* WoW KPI Delta Strip */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" data-testid="weekly-digest-wow-grid">
          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="wow-kpi-meetings">
            <p className="text-xs text-muted-foreground">{copy.kpiMeetings}</p>
            <div className="flex flex-wrap items-baseline justify-between gap-1.5">
              <span className="text-xl font-semibold tabular-nums text-foreground">
                {model.meetingsCount.thisWeek}
              </span>
              <Badge variant={deltaBadgeVariant(model.meetingsCount.delta)}>
                {formatSignedDelta(model.meetingsCount.delta)}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {copy.kpiMeetingsSub(model.meetingsCount.lastWeek, durationThisStr, durationDeltaStr)}
            </p>
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="wow-kpi-decisions">
            <p className="text-xs text-muted-foreground">{copy.kpiDecisions}</p>
            {model.decisionsAvailable ? (
              <>
                <div className="flex flex-wrap items-baseline justify-between gap-1.5">
                  <span className="text-xl font-semibold tabular-nums text-foreground">
                    {model.decisionsCount.thisWeek}
                  </span>
                  <Badge variant={deltaBadgeVariant(model.decisionsCount.delta)}>
                    {formatSignedDelta(model.decisionsCount.delta)}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {copy.kpiDecisionsSub(model.decisionsCount.lastWeek)}
                </p>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{copy.unavailable}</p>
            )}
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="wow-kpi-actions">
            <p className="text-xs text-muted-foreground">{copy.kpiActions}</p>
            {model.actions.available ? (
              <>
                <div className="flex flex-wrap items-baseline justify-between gap-1.5">
                  <span className="text-xl font-semibold tabular-nums text-foreground">
                    {model.actions.openCount}
                  </span>
                  {model.actions.overdueCount > 0 && (
                    <Badge variant="destructive">{copy.entityOverdue(model.actions.overdueCount)}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {copy.kpiActionsSub(
                    model.actions.overdueCount,
                    model.actions.dueThisWeekCount,
                    model.actions.unassignedCount,
                  )}
                </p>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">{copy.unavailable}</p>
            )}
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="wow-kpi-linkage">
            <p className="text-xs text-muted-foreground">{copy.kpiLinkage}</p>
            <div className="flex flex-wrap items-baseline justify-between gap-1.5">
              <span className="text-xl font-semibold tabular-nums text-foreground">
                {model.crmProjectLinkage.thisWeekPct}%
              </span>
              <Badge variant={deltaBadgeVariant(model.crmProjectLinkage.deltaPoints)}>
                {formatSignedDelta(model.crmProjectLinkage.deltaPoints, '%')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {copy.kpiLinkageSub(
                model.crmProjectLinkage.thisWeekCount,
                model.crmProjectLinkage.thisWeekTotal,
                model.crmProjectLinkage.lastWeekPct,
              )}
            </p>
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3" data-testid="wow-kpi-transcript">
            <p className="text-xs text-muted-foreground">{copy.kpiTranscript}</p>
            <div className="flex flex-wrap items-baseline justify-between gap-1.5">
              <span className="text-xl font-semibold tabular-nums text-foreground">
                {model.transcriptCoverage.thisWeekPct}%
              </span>
              <Badge variant={deltaBadgeVariant(model.transcriptCoverage.deltaPoints)}>
                {formatSignedDelta(model.transcriptCoverage.deltaPoints, '%')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {copy.kpiTranscriptSub(
                model.transcriptCoverage.thisWeekCount,
                model.transcriptCoverage.thisWeekTotal,
                model.transcriptCoverage.lastWeekPct,
              )}
            </p>
          </div>
        </div>

        {model.loadSummary && (
          <p className="text-xs text-muted-foreground" data-testid="weekly-digest-owner-load-note">
            {copy.loadOwnerNote(
              formatCompactDuration(model.loadSummary.personMinutes, locale),
              model.loadSummary.meetings,
              model.loadSummary.trimSeriesCount,
            )}
          </p>
        )}

        {/* Customer / Deal / Project Weekly Highlights Rollup */}
        <section className="space-y-2.5 border-t border-border pt-4" data-testid="weekly-digest-entities">
          <div className="space-y-0.5">
            <h3 className="text-sm font-medium text-foreground">{copy.entitiesTitle}</h3>
            <p className="text-xs text-muted-foreground">{copy.entitiesDesc}</p>
          </div>

          {model.entityHighlights.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="weekly-digest-entities-empty">
              {copy.entitiesEmpty}
            </p>
          ) : (
            <ul className="grid gap-2.5 sm:grid-cols-2" data-testid="weekly-digest-entities-list">
              {model.entityHighlights.map((item) => {
                const kindLabel =
                  item.kind === 'deal'
                    ? copy.kindDeal
                    : item.kind === 'party'
                      ? copy.kindParty
                      : copy.kindProject;
                return (
                  <li
                    key={item.key}
                    className="space-y-1.5 rounded-lg border border-border p-3 text-xs"
                    data-testid="weekly-digest-entity-row"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{kindLabel}</Badge>
                        <EntityDeepLink slug={slug} item={item} />
                      </div>
                      {item.overdueActionsCount > 0 && (
                        <Badge variant="destructive">
                          {copy.entityOverdue(item.overdueActionsCount)}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {copy.entityMeta(item.meetingsCount, item.decisionsCount, item.openActionsCount)}
                    </p>
                    {item.latestDecisionText && (
                      <p className="text-xs text-foreground">{item.latestDecisionText}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Opt-in Click-Only 5+1 Weekly Highlights */}
        <section className="space-y-2.5 border-t border-border pt-4" data-testid="weekly-digest-highlights">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">{copy.highlightsTitle}</h3>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={disabled || highlightsLoading}
              loading={highlightsLoading}
              onClick={() => void handleLoadHighlights()}
              data-testid="weekly-digest-load-highlights"
            >
              {highlightsLoading
                ? copy.loadingHighlightsButton
                : loadedHighlights !== null
                  ? copy.reloadHighlightsButton
                  : copy.loadHighlightsButton}
            </Button>
          </div>

          {highlightsError !== null && (
            <p className="text-xs text-destructive" role="alert" data-testid="weekly-digest-highlights-error">
              {copy.highlightsLoadError(highlightsError)}
            </p>
          )}

          {loadedHighlights === null ? (
            <p className="text-xs text-muted-foreground" data-testid="weekly-digest-highlights-hint">
              {copy.highlightsHint}
            </p>
          ) : model.highlights.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="weekly-digest-highlights-empty">
              {copy.highlightsEmptyThisWeek}
            </p>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground" data-testid="weekly-digest-highlights-summary">
                {copy.highlightsLoadedSummary(model.highlights.length)}
              </p>
              {highlightsTruncated && (
                <p className="text-xs text-muted-foreground">{copy.highlightsTruncatedNote}</p>
              )}
              <ul className="space-y-2" data-testid="weekly-digest-highlights-list">
                {model.highlights.map((clip) => (
                  <li
                    key={clip.highlightId}
                    className="space-y-1 rounded-md border border-border bg-muted/20 p-3 text-xs"
                    data-testid="weekly-digest-highlight-row"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary" className="font-mono">
                          [{clip.timestampLabel}]
                        </Badge>
                        <Link
                          to="/$slug/meetings/$id"
                          params={{ slug, id: clip.meetingId }}
                          className={`inline-flex items-center font-medium text-link underline ${PHONE_TARGET}`}
                        >
                          {clip.meetingTitle}
                        </Link>
                      </div>
                      <span className="text-xs text-muted-foreground">{clip.speakerLabel}</span>
                    </div>
                    <p className="text-xs text-foreground">&ldquo;{clip.quote}&rdquo;</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </CardContent>
    </Card>
  );
}
