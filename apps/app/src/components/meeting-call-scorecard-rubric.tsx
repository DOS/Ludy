// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Sales/CS Call Scorecard Rubric section (Initiative 4L-2, #13008):
// selectable rubric mode (Sales B2B BANT-VN / CSKH & Renewal / General), transparent 0-100 score &
// grade, 5 weighted dimensions with clickable [mm:ss] transcript jumps and manual overrides,
// linked CRM Deal/Customer context chip from already-cached links (zero extra RPCs), ephemeral
// private coaching note via @ludy/ui <Textarea /> wiped on orgId:meetingId:redactedEpoch change
// and sign-out (subscribeCeremonySignedOut), and 1-click scrubbed Copy + Markdown export.
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale } from 'use-intl';
import type { MeetingLink, MeetingResults, TranscriptSegment } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { subscribeCeremonySignedOut } from '../lib/ceremony-boot.ts';
import {
  copyScorecardText,
  type MeetingCoachingScorecardModel,
} from '../lib/meeting-coaching-scorecard.ts';
import {
  CALL_RUBRIC_COPY,
  CALL_RUBRIC_MODES,
  COACHING_NOTE_MAX_CHARS,
  buildCallScorecardRubric,
  callScorecardFilename,
  downloadTextFile,
  formatCallScorecardCopyText,
  formatCallScorecardMarkdown,
  resolveWeeklyLocale,
  type CallRubricMode,
  type CallScorecardGrade,
  type RubricDimensionId,
  type RubricDimensionStatus,
  type RubricManualOverride,
  type RubricOverridesMap,
  type WeeklyScorecardLocale,
} from '../lib/meeting-weekly-scorecard.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

export interface MeetingCallScorecardRubricProps {
  readonly slug: string;
  readonly resetKey: string;
  readonly baseModel: MeetingCoachingScorecardModel;
  readonly segments: readonly TranscriptSegment[];
  readonly isRecorder: boolean;
  readonly resultsData?: MeetingResults | null | undefined;
  readonly links?: readonly MeetingLink[] | null | undefined;
  readonly onJump: (seconds: number) => void;
}

interface RubricUiCopy {
  readonly sectionTitle: string;
  readonly sectionDesc: string;
  readonly modeGroupLegend: string;
  readonly weightSummary: string;
  readonly linkedContextLabel: string;
  readonly kindDeal: string;
  readonly kindParty: string;
  readonly overridePass: string;
  readonly overrideNeedsWork: string;
  readonly overrideResetHint: string;
  readonly manualTag: string;
  readonly jumpAria: (time: string) => string;
  readonly noteLabel: string;
  readonly notePlaceholder: string;
  readonly notePrivacyHint: string;
  readonly copyRubricButton: string;
  readonly copiedRubricButton: string;
  readonly downloadMdButton: string;
  readonly statusCopied: string;
  readonly statusCopyFailed: string;
  readonly statusDownloadedMd: string;
  readonly statusDownloadFailed: string;
}

const RUBRIC_UI_COPY: Record<WeeklyScorecardLocale, RubricUiCopy> = {
  vi: {
    sectionTitle: 'Phiếu chấm điểm chất lượng cuộc gọi (0-100)',
    sectionDesc: 'Chấm điểm minh bạch 5 tiêu chí từ lời thoại hiển thị, hỗ trợ chỉnh tay từng mục và ghi chú huấn luyện riêng.',
    modeGroupLegend: 'Chọn bộ tiêu chí chấm điểm cuộc gọi',
    weightSummary: '5 tiêu chí, mỗi tiêu chí 20 điểm (Tốt >= 80, Khá 60-79, Cần cải thiện < 60)',
    linkedContextLabel: 'Hồ sơ CRM gắn kèm:',
    kindDeal: 'Cơ hội',
    kindParty: 'Khách hàng',
    overridePass: 'Đạt',
    overrideNeedsWork: 'Cần bổ sung',
    overrideResetHint: 'Bấm lại nút đang chọn để quay về chấm tự động.',
    manualTag: 'Chỉnh tay',
    jumpAria: (time) => `Mở lời thoại tại ${time}`,
    noteLabel: 'Ghi chú huấn luyện riêng (chỉ lưu tạm trong phiên)',
    notePlaceholder: 'Ghi nhanh điểm tốt và 1-2 hành động cần chỉnh cho cuộc gọi tiếp theo...',
    notePrivacyHint: 'Ghi chú chỉ giữ tạm trong bộ nhớ trang, tự xóa khi đăng xuất, ẩn thông tin hoặc đổi cuộc họp; không sửa dữ liệu CRM và không tự động gửi.',
    copyRubricButton: 'Sao chép phiếu chấm điểm',
    copiedRubricButton: 'Đã sao chép',
    downloadMdButton: 'Tải Markdown (.md)',
    statusCopied: 'Đã sao chép phiếu chấm điểm và ghi chú đã ẩn thông tin nhạy cảm.',
    statusCopyFailed: 'Không thể sao chép phiếu chấm điểm. Vui lòng thử lại.',
    statusDownloadedMd: 'Đã tải tệp Markdown (.md) phiếu chấm điểm đã ẩn thông tin nhạy cảm.',
    statusDownloadFailed: 'Không thể tải tệp Markdown trên trình duyệt hiện tại.',
  },
  en: {
    sectionTitle: 'Interactive Call Quality Scorecard (0-100)',
    sectionDesc: 'Transparent 5-dimension scoring from visible transcript cues with manual overrides and a private coaching note.',
    modeGroupLegend: 'Select call scorecard rubric mode',
    weightSummary: '5 dimensions x 20 pts each (Strong >= 80, Fair 60-79, Needs work < 60)',
    linkedContextLabel: 'Linked CRM context:',
    kindDeal: 'Deal',
    kindParty: 'Customer',
    overridePass: 'Passed',
    overrideNeedsWork: 'Needs follow-up',
    overrideResetHint: 'Click an active override again to restore automatic detection.',
    manualTag: 'Manual',
    jumpAria: (time) => `Jump to transcript at ${time}`,
    noteLabel: 'Private coaching note (ephemeral session state)',
    notePlaceholder: 'Jot down strengths and 1-2 adjustments for the next call...',
    notePrivacyHint: 'Kept only in temporary page memory and wiped on sign-out, redaction, or meeting switch; never mutates CRM data or auto-sends.',
    copyRubricButton: 'Copy scorecard note',
    copiedRubricButton: 'Copied',
    downloadMdButton: 'Download Markdown (.md)',
    statusCopied: 'Copied scrubbed call scorecard and coaching note.',
    statusCopyFailed: 'Could not copy call scorecard. Please try again.',
    statusDownloadedMd: 'Downloaded scrubbed call scorecard Markdown (.md).',
    statusDownloadFailed: 'Could not download Markdown file in this browser.',
  },
};

function gradeBadgeVariant(grade: CallScorecardGrade): 'success' | 'warning' | 'destructive' {
  if (grade === 'good') return 'success';
  if (grade === 'fair') return 'warning';
  return 'destructive';
}

function dimensionBadgeVariant(status: RubricDimensionStatus): 'success' | 'warning' | 'outline' {
  if (status === 'passed') return 'success';
  if (status === 'partial') return 'warning';
  return 'outline';
}

export function MeetingCallScorecardRubric({
  slug,
  resetKey,
  baseModel,
  segments,
  isRecorder,
  resultsData,
  links,
  onJump,
}: MeetingCallScorecardRubricProps) {
  const locale = resolveWeeklyLocale(useLocale());
  const ui = RUBRIC_UI_COPY[locale];
  const rubricCopy = CALL_RUBRIC_COPY[locale];
  const idBase = useId();
  const headingId = `${idBase}-rubric-heading`;
  const noteId = `${idBase}-coaching-note`;

  const [selectedModeOverride, setSelectedModeOverride] = useState<CallRubricMode | null>(null);
  const [overrides, setOverrides] = useState<RubricOverridesMap>({});
  const [coachingNote, setCoachingNote] = useState('');
  const [downloadStatus, setDownloadStatus] = useState<{ text: string; isError: boolean } | null>(null);

  const copyFeedback = useCopyFeedback(copyScorecardText);
  const { reset: resetCopy } = copyFeedback;

  // Wipe all ephemeral coaching state on orgId:meetingId:redactedEpoch change.
  useEffect(() => {
    setSelectedModeOverride(null);
    setOverrides({});
    setCoachingNote('');
    setDownloadStatus(null);
    resetCopy();
  }, [resetKey, resetCopy]);

  // Wipe all ephemeral coaching state immediately on sign-out.
  useEffect(() => {
    return subscribeCeremonySignedOut(() => {
      setSelectedModeOverride(null);
      setOverrides({});
      setCoachingNote('');
      setDownloadStatus(null);
      resetCopy();
    });
  }, [resetCopy]);

  const rubric = useMemo(
    () =>
      buildCallScorecardRubric({
        baseModel,
        segments,
        isRecorder,
        results: resultsData,
        links,
        mode: selectedModeOverride,
        overrides,
        locale,
      }),
    [baseModel, segments, isRecorder, resultsData, links, selectedModeOverride, overrides, locale],
  );

  const cleanSlug = typeof slug === 'string' ? slug.trim() : '';

  const toggleOverride = (dimId: RubricDimensionId, value: RubricManualOverride) => {
    setOverrides((prev) => {
      const next: RubricOverridesMap = { ...prev };
      if (next[dimId] === value) {
        delete next[dimId];
      } else {
        next[dimId] = value;
      }
      return next;
    });
    setDownloadStatus(null);
    resetCopy();
  };

  const handleCopyRubric = () => {
    setDownloadStatus(null);
    const text = formatCallScorecardCopyText(rubric, coachingNote, locale);
    copyFeedback.run(text);
  };

  const handleDownloadMd = () => {
    resetCopy();
    const md = formatCallScorecardMarkdown(rubric, coachingNote, locale);
    const filename = callScorecardFilename(rubric.meetingTitle, locale);
    const ok = downloadTextFile(md, filename, 'text/markdown;charset=utf-8');
    setDownloadStatus({
      text: ok ? ui.statusDownloadedMd : ui.statusDownloadFailed,
      isError: !ok,
    });
  };

  const liveStatusText =
    copyFeedback.state === 'copied'
      ? ui.statusCopied
      : copyFeedback.state === 'failed'
        ? ui.statusCopyFailed
        : (downloadStatus?.text ?? null);
  const liveStatusIsError = copyFeedback.state === 'failed' || downloadStatus?.isError === true;

  return (
    <section
      className="space-y-4 border-t border-border pt-4"
      aria-labelledby={headingId}
      data-testid="call-scorecard-rubric"
      data-rubric-mode={rubric.mode}
    >
      {/* Rubric Header & Score Badge */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 id={headingId} className="text-sm font-medium text-foreground">
            {ui.sectionTitle}
          </h3>
          <p className="text-xs text-muted-foreground">{ui.sectionDesc}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2" data-testid="call-scorecard-score-summary">
          <span
            className="font-mono text-lg font-semibold tabular-nums text-foreground"
            data-testid="call-scorecard-score-value"
          >
            {rubric.score}/{rubric.maxScore}
          </span>
          <Badge variant={gradeBadgeVariant(rubric.grade)} data-testid="call-scorecard-grade-badge">
            {rubricCopy.gradeLabels[rubric.grade]}
          </Badge>
        </div>
      </div>

      {/* Linked CRM Deal / Customer Context Chips (from cached links, zero extra RPCs) */}
      {rubric.linkedCrmContext.length > 0 && cleanSlug !== '' && (
        <div
          className="flex flex-wrap items-center gap-2 text-xs"
          data-testid="call-scorecard-crm-context"
        >
          <span className="text-muted-foreground">{ui.linkedContextLabel}</span>
          {rubric.linkedCrmContext.map((chip) => {
            const prefix = chip.kind === 'deal' ? ui.kindDeal : ui.kindParty;
            if (chip.kind === 'deal') {
              return (
                <Link
                  key={`deal:${chip.id}`}
                  to="/$slug/deals/$dealId"
                  params={{ slug: cleanSlug, dealId: chip.id }}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-link underline max-md:min-h-11"
                  data-testid="call-scorecard-crm-chip"
                >
                  <span>{prefix}:</span>
                  <span>{chip.displayName}</span>
                </Link>
              );
            }
            return (
              <Link
                key={`party:${chip.id}`}
                to="/$slug/contacts/$contactId"
                params={{ slug: cleanSlug, contactId: chip.id }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs font-medium text-link underline max-md:min-h-11"
                data-testid="call-scorecard-crm-chip"
              >
                <span>{prefix}:</span>
                <span>{chip.displayName}</span>
              </Link>
            );
          })}
        </div>
      )}

      {/* Selectable Rubric Mode Switcher */}
      <div className="space-y-1.5">
        <fieldset
          className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
          data-testid="call-scorecard-mode-switcher"
        >
          <legend className="sr-only">{ui.modeGroupLegend}</legend>
          {CALL_RUBRIC_MODES.map((modeOption) => {
            const active = rubric.mode === modeOption;
            return (
              <Button
                key={modeOption}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                className="max-md:min-h-11"
                aria-pressed={active}
                onClick={() => {
                  setSelectedModeOverride(modeOption);
                  setDownloadStatus(null);
                  resetCopy();
                }}
                data-testid={`call-scorecard-mode-${modeOption}`}
              >
                {rubricCopy.modeLabels[modeOption]}
              </Button>
            );
          })}
        </fieldset>
        <p className="text-xs text-muted-foreground">{ui.weightSummary}</p>
      </div>

      {/* 5-Dimension Interactive Checklist */}
      <ul className="divide-y divide-border rounded-lg border border-border" data-testid="call-scorecard-dimensions">
        {rubric.dimensions.map((dim) => {
          const title = rubricCopy.dimensionTitles[rubric.mode][dim.id];
          const hint = rubricCopy.dimensionHints[rubric.mode][dim.id];
          const statusLabel = rubricCopy.statusLabels[dim.effectiveStatus];
          return (
            <li
              key={dim.id}
              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
              data-testid={`call-rubric-dim-${dim.id}`}
              data-effective-status={dim.effectiveStatus}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={dimensionBadgeVariant(dim.effectiveStatus)}>{statusLabel}</Badge>
                  <span className="text-sm font-medium text-foreground">{title}</span>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">
                    {dim.score}/{dim.weight}
                  </span>
                  {dim.override !== null && (
                    <Badge variant="secondary">{ui.manualTag}</Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{hint}</p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {dim.citationSeconds !== null && dim.citationLabel !== null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="font-mono text-xs text-link underline max-md:min-h-11"
                    aria-label={ui.jumpAria(dim.citationLabel)}
                    onClick={() => onJump(dim.citationSeconds!)}
                    data-testid={`call-rubric-jump-${dim.id}`}
                  >
                    [{dim.citationLabel}]
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={dim.override === 'passed' ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={dim.override === 'passed'}
                  onClick={() => toggleOverride(dim.id, 'passed')}
                  data-testid={`call-rubric-override-pass-${dim.id}`}
                >
                  {ui.overridePass}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={dim.override === 'needs_work' ? 'destructive' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={dim.override === 'needs_work'}
                  onClick={() => toggleOverride(dim.id, 'needs_work')}
                  data-testid={`call-rubric-override-needs-${dim.id}`}
                >
                  {ui.overrideNeedsWork}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">{ui.overrideResetHint}</p>

      {/* Private Reviewer Coaching Note (@ludy/ui <Textarea />) */}
      <div className="space-y-1.5">
        <Label htmlFor={noteId} className="text-xs font-medium text-foreground">
          {ui.noteLabel}
        </Label>
        <Textarea
          id={noteId}
          rows={3}
          maxLength={COACHING_NOTE_MAX_CHARS}
          value={coachingNote}
          placeholder={ui.notePlaceholder}
          onChange={(e) => {
            setCoachingNote(e.target.value);
            setDownloadStatus(null);
            resetCopy();
          }}
          data-testid="call-scorecard-coaching-note"
        />
        <p className="text-xs text-muted-foreground">{ui.notePrivacyHint}</p>
      </div>

      {/* 1-Click Scrubbed Copy & Markdown Export */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          onClick={handleCopyRubric}
          data-testid="rubric-scorecard-copy"
        >
          {copyFeedback.state === 'copied' ? ui.copiedRubricButton : ui.copyRubricButton}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          onClick={handleDownloadMd}
          data-testid="rubric-scorecard-download-md"
        >
          {ui.downloadMdButton}
        </Button>
      </div>

      <div
        role="status"
        aria-live="polite"
        className={
          liveStatusIsError
            ? 'text-xs text-destructive empty:hidden'
            : 'text-xs text-muted-foreground empty:hidden'
        }
        data-testid="rubric-scorecard-export-status"
      >
        {liveStatusText}
      </div>
    </section>
  );
}
