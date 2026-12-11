// SPDX-License-Identifier: AGPL-3.0-only
// 1-click customer handover package ZIP card for completed sealed non-confidential eSign envelopes (#8021, Slice 48).
// Works 100% client-side and AI-off regardless of whether Finance or CRM modules are installed.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage } from '../../lib/api.ts';
import { serverOrigin } from '../../lib/api-base.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  HANDOVER_MAX_LINKED_DOCS,
  buildSignHandoverZipPackage,
  filterEligibleHandoverDescendants,
  isHandoverPackageEligible,
  type HandoverEnvelopeLike,
  type HandoverProgress,
} from '../../lib/sign-handover-zip.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

interface SignHandoverPackageCardProps {
  envelope: HandoverEnvelopeLike;
}

function triggerZipDownload(zipBytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(zipBytes.byteLength);
  copy.set(zipBytes);
  const blob = new Blob([copy.buffer], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SignHandoverPackageCard({ envelope }: SignHandoverPackageCardProps) {
  const t = useTranslations('sign');
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<HandoverProgress | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const eligible = isHandoverPackageEligible(envelope);

  const lineageQuery = useQuery({
    queryKey: ['sign', 'envelope', 'lineage', envelope.id],
    queryFn: () => signApi.getEnvelopeLineage(envelope.id),
    enabled: eligible && Boolean(envelope.id),
  });

  const installmentsQuery = useQuery({
    queryKey: ['sign', 'envelope', 'installments', envelope.id],
    queryFn: () => signApi.listInstallments(envelope.id),
    enabled: eligible && Boolean(envelope.id),
  });

  const { eligible: eligibleDescendants, skippedCount, truncatedCount } = useMemo(
    () => filterEligibleHandoverDescendants(lineageQuery.data?.descendants ?? [], HANDOVER_MAX_LINKED_DOCS),
    [lineageQuery.data?.descendants],
  );

  if (!eligible) {
    return null;
  }

  const totalDocs = 1 + eligibleDescendants.length;

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    setProgress({ completed: 0, total: totalDocs });
    try {
      let origin: string | null = null;
      try {
        origin = serverOrigin();
      } catch {
        origin = null;
      }

      const result = await buildSignHandoverZipPackage({
        envelope,
        descendants: lineageQuery.data?.descendants ?? [],
        installments: installmentsQuery.data?.items,
        verifyOrigin: origin,
        onProgress: (next) => setProgress(next),
      });

      triggerZipDownload(result.zipBytes, result.filename);
      toast(
        t('handover.downloadedToast', {
          count: String(result.bundledDocCount),
        }),
      );
    } catch (err) {
      const msg = errorMessage(err);
      setDownloadError(msg);
      toast(msg, 'error');
    } finally {
      setDownloading(false);
      setProgress(null);
    }
  };

  return (
    <Card data-testid="sign-handover-package-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('handover.cardTitle')}</CardTitle>
          <Badge variant="secondary" data-testid="sign-handover-doc-count">
            {t('handover.docCountBadge', { count: String(totalDocs) })}
          </Badge>
        </div>
        <CardDescription className="text-xs">{t('handover.cardSubtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        <ul className="space-y-1.5" data-testid="sign-handover-preview-list">
          <li className="rounded-md border border-border bg-muted/20 p-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">{t('handover.primaryContractBadge')}</Badge>
              {envelope.certificateFileId ? (
                <Badge variant="secondary">{t('handover.includesCertificateBadge')}</Badge>
              ) : null}
            </div>
            <p className="mt-1 break-words font-medium text-foreground">{envelope.title}</p>
            {envelope.certificateCode ? (
              <p className="break-all font-mono text-xs text-muted-foreground">{envelope.certificateCode}</p>
            ) : null}
          </li>

          {eligibleDescendants.map((child) => (
            <li
              key={child.id}
              className="rounded-md border border-border bg-muted/20 p-2"
              data-testid={`sign-handover-linked-${child.id}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {child.relationshipKind ? (
                  <Badge variant="outline">{t(`followup.kinds.${child.relationshipKind}`)}</Badge>
                ) : (
                  <Badge variant="outline">{t('handover.linkedDocBadge')}</Badge>
                )}
                <Badge variant="success">{t('statuses.completed')}</Badge>
              </div>
              <p className="mt-1 break-words font-medium text-foreground">{child.title}</p>
              {child.certificateCode ? (
                <p className="break-all font-mono text-xs text-muted-foreground">{child.certificateCode}</p>
              ) : null}
            </li>
          ))}
        </ul>

        <p className="text-xs text-muted-foreground">{t('handover.readmeIncludedNote')}</p>

        {skippedCount > 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-handover-skipped-note">
            {t('handover.skippedNote', { count: String(skippedCount) })}
          </p>
        ) : null}

        {truncatedCount > 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-handover-truncated-note">
            {t('handover.truncatedNote', {
              limit: String(HANDOVER_MAX_LINKED_DOCS),
              count: String(truncatedCount),
            })}
          </p>
        ) : null}

        {downloadError ? <ErrorText>{downloadError}</ErrorText> : null}

        <Button
          type="button"
          className="w-full min-h-11"
          disabled={downloading}
          onClick={() => void handleDownload()}
          data-testid="sign-handover-zip-btn"
        >
          {downloading && progress
            ? t('handover.downloadingProgress', {
                completed: String(progress.completed),
                total: String(progress.total),
              })
            : t('handover.downloadButton')}
        </Button>
      </CardContent>
    </Card>
  );
}
