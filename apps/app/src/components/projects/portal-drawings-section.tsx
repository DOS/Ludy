// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 2 (#13082): Latest-Only IFC Client Portal Drawing Viewer.
// Mounted in /-/portal#<token> when portal_link_open_v2 returns portal-visible drawings
// that have an approved current IFC revision.
// Strictly read-only: displays ONLY the latest approved IFC revision per drawing and
// downloads via POST /api/projects/portal/deliverable/download with { token, drawingRevisionId }
// (forwarding OTP session header automatically when required).
import { useState } from 'react';
import {
  vietnamToday,
  type ProjectPortalPublicDrawing,
} from '@ludy/kernel-contract';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import { formatFileSize } from '../../lib/format.ts';
import { drawingMimeShortLabel } from '../../lib/project-drawings.ts';
import { downloadProjectPortalDrawingRevision } from '../../lib/project-portal.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';
import { ErrorText } from '../ui.tsx';

export interface PortalDrawingsSectionProps {
  drawings: readonly ProjectPortalPublicDrawing[];
  token: string;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
}

function formatApprovedDay(iso: string, formatDate: (d: string) => string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

export function PortalDrawingsSection({
  drawings,
  token,
  onOtpRequired,
  onInvalidLink,
}: PortalDrawingsSectionProps) {
  const t = useTranslations('projects.portal.public.drawings');
  const tPublic = useTranslations('projects.portal.public');
  const f = useFormat();

  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  if (drawings.length === 0) {
    return null;
  }

  const handleDownload = async (drawing: ProjectPortalPublicDrawing) => {
    if (!token.trim()) return;
    const revision = drawing.currentRevision;
    setDownloadingId(revision.id);
    setDownloadError(null);
    try {
      const res = await downloadProjectPortalDrawingRevision(token, revision.id);
      if (res.kind === 'ok') {
        triggerBlobDownload(res.blob, revision.filename);
      } else if (res.kind === 'otpRequired') {
        setDownloadError(tPublic('feedbackReverifyNeeded'));
        onOtpRequired?.();
      } else if (res.kind === 'rateLimited') {
        setDownloadError(tPublic('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setDownloadError(t('downloadUnavailable'));
        onInvalidLink?.();
      } else {
        setDownloadError(
          publicErrorMessage(res.code ? { code: res.code } : null, tPublic('error')),
        );
      }
    } catch (err) {
      setDownloadError(publicErrorMessage(err, tPublic('error')));
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <section
      className="space-y-4"
      aria-label={t('sectionAria')}
      data-testid="client-portal-drawings-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold text-muted-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Badge variant="success" className="tabular-nums" data-testid="portal-drawings-count">
          {t('countBadge', { count: String(drawings.length) })}
        </Badge>
      </div>

      {downloadError && <ErrorText>{downloadError}</ErrorText>}

      <div className="space-y-3" data-testid="portal-drawings-list">
        {drawings.map((drawing) => {
          const rev = drawing.currentRevision;
          const isDownloading = downloadingId === rev.id;
          const approvedDay = formatApprovedDay(rev.approvedAt, f.date);
          return (
            <Card
              key={drawing.id}
              className="border-success/35"
              data-testid={`portal-drawing-card-${drawing.id}`}
            >
              <CardContent className="space-y-3 p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant="outline"
                        className="font-mono text-xs"
                        data-testid={`portal-drawing-number-${drawing.id}`}
                      >
                        {drawing.drawingNumber}
                      </Badge>
                      <Badge variant="secondary">{t(`disciplines.${drawing.discipline}`)}</Badge>
                      <Badge
                        variant="success"
                        data-testid={`portal-drawing-ifc-badge-${drawing.id}`}
                      >
                        {t('ifcRevisionBadge', { code: rev.revisionCode })}
                      </Badge>
                      {drawing.sheetSize && (
                        <Badge variant="outline" className="text-xs">
                          {drawing.sheetSize}
                        </Badge>
                      )}
                      {drawing.scaleLabel && (
                        <Badge variant="outline" className="text-xs">
                          {drawing.scaleLabel}
                        </Badge>
                      )}
                    </div>
                    <h3 className="break-words text-sm font-semibold text-foreground">
                      {drawing.title}
                    </h3>
                    {drawing.description && (
                      <p className="whitespace-pre-line break-words text-xs text-muted-foreground">
                        {drawing.description}
                      </p>
                    )}
                  </div>

                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 w-full shrink-0 gap-1.5 sm:w-auto"
                    disabled={isDownloading}
                    onClick={() => void handleDownload(drawing)}
                    data-testid={`portal-drawing-download-${rev.id}`}
                  >
                    <ProjectIcon name="download" className="size-4" />
                    <span>{isDownloading ? t('downloadingBtn') : t('downloadBtn')}</span>
                  </Button>
                </div>

                {rev.changeSummary && (
                  <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
                    <span className="font-medium">{t('changeSummaryLabel')}</span>{' '}
                    {rev.changeSummary}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="break-all font-medium text-foreground">{rev.filename}</span>
                  <span>{drawingMimeShortLabel(rev.mimeType)}</span>
                  <span className="tabular-nums">{formatFileSize(rev.byteSize)}</span>
                  {approvedDay && (
                    <span>{t('approvedOn', { date: approvedDay })}</span>
                  )}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
