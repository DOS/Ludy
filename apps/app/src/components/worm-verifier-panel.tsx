// SPDX-License-Identifier: AGPL-3.0-only
// Pure-browser Offline SHA-256 WORM Verifier drop-zone component (#8734 BRIEF-3; Refs #8572).
// Integrated into YearArchivePanel and Month-End Hub so owners and auditors can verify downloaded
// `crove-year-archive-v1` or `ludy-period-archive-v1` manifests + local files completely offline
// using Web Crypto (`crypto.subtle.digest('SHA-256', ...)`) with zero server round-trips.
import { useId, useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { shortSha256 } from '../lib/month-end-hub.ts';
import {
  parseWormManifest,
  verifyLocalFilesAgainstManifest,
  type ParsedWormManifest,
  type WormVerificationReport,
} from '../lib/worm-verifier.ts';
import { ErrorText } from './ui.tsx';

export function WormVerifierPanel({
  className,
  hashFile,
  testId = 'worm-offline-verifier',
}: {
  className?: string | undefined;
  hashFile?: ((file: File) => Promise<string>) | undefined;
  testId?: string | undefined;
}) {
  const t = useTranslations('wormVerifier');
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [manifest, setManifest] = useState<ParsedWormManifest | null>(null);
  const [manifestFileName, setManifestFileName] = useState<string | null>(null);
  const [localFiles, setLocalFiles] = useState<File[]>([]);
  const [report, setReport] = useState<WormVerificationReport | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const processFiles = async (incoming: FileList | readonly File[] | null) => {
    if (!incoming || incoming.length === 0) return;
    setError(null);
    const list = Array.from(incoming);

    let nextManifest = manifest;
    let nextManifestName = manifestFileName;
    let firstJsonError: 'invalid_json' | 'unsupported_format' | 'invalid_entries' | null = null;
    const dataFiles: File[] = [];

    try {
      for (const file of list) {
        const lower = file.name.trim().toLowerCase();
        if (lower.endsWith('.json') || file.type === 'application/json') {
          const text = typeof file.text === 'function' ? await file.text() : await new Response(file).text();
          const parsed = parseWormManifest(text);
          if (parsed.ok) {
            nextManifest = parsed.manifest;
            nextManifestName = file.name;
            continue;
          }
          if (firstJsonError === null) {
            firstJsonError = parsed.error;
          }
        }
        dataFiles.push(file);
      }
    } catch {
      setError(t('errors.verifyFailed'));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    if (!nextManifest) {
      setError(
        firstJsonError === 'invalid_json'
          ? t('errors.invalidJson')
          : firstJsonError === 'unsupported_format'
            ? t('errors.unsupportedFormat')
            : firstJsonError === 'invalid_entries'
              ? t('errors.invalidEntries')
              : t('errors.manifestRequired'),
      );
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    const mergedFiles =
      nextManifest !== manifest && dataFiles.length === 0
        ? []
        : nextManifest !== manifest
          ? dataFiles
          : mergeUniqueFiles(localFiles, dataFiles);

    setManifest(nextManifest);
    setManifestFileName(nextManifestName);
    setLocalFiles(mergedFiles);

    setVerifying(true);
    try {
      const verified = await verifyLocalFilesAgainstManifest(nextManifest, mergedFiles, hashFile);
      setReport(verified);
    } catch {
      setError(t('errors.verifyFailed'));
    } finally {
      setVerifying(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    void processFiles(event.dataTransfer?.files ?? null);
  };

  const handleReset = () => {
    setManifest(null);
    setManifestFileName(null);
    setLocalFiles([]);
    setReport(null);
    setError(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <Card className={cn('space-y-3 p-4', className)} data-testid={testId}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            <Badge variant="outline" data-testid={`${testId}-offline-badge`}>
              <NavIcon name="signVerify" className="size-3.5" />
              <span>{t('offlineBadge')}</span>
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {(manifest || error) && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11"
            onClick={handleReset}
            data-testid={`${testId}-reset`}
          >
            {t('reset')}
          </Button>
        )}
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-5 text-center transition-colors',
          dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/20',
        )}
        data-testid={`${testId}-dropzone`}
      >
        <p className="text-xs text-muted-foreground">
          {manifest ? t('dropMoreFilesHint') : t('dropManifestHint')}
        </p>
        <input
          ref={fileInputRef}
          id={inputId}
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => void processFiles(e.target.files)}
          className="sr-only"
          data-testid={`${testId}-input`}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          disabled={verifying}
          loading={verifying}
          onClick={() => fileInputRef.current?.click()}
          data-testid={`${testId}-pick-btn`}
        >
          {verifying ? t('verifying') : manifest ? t('addFilesButton') : t('selectFilesButton')}
        </Button>
      </div>

      {error && <ErrorText>{error}</ErrorText>}

      {manifest && report && (
        <div className="space-y-2.5" data-testid={`${testId}-results`}>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
            <Badge variant="secondary">{manifest.format}</Badge>
            <span className="font-medium text-foreground">{manifest.label}</span>
            {manifestFileName && <span className="truncate text-muted-foreground">{manifestFileName}</span>}
            <span className="ml-auto font-mono text-muted-foreground tabular-nums">
              {t('countsSummary', {
                matched: String(report.matchedCount),
                tampered: String(report.tamperedCount),
                missing: String(report.missingCount),
              })}
            </span>
          </div>

          {report.tamperedCount > 0 ? (
            <p className="text-xs font-medium text-destructive" role="alert" data-testid={`${testId}-status`}>
              {t('statusTampered', { count: String(report.tamperedCount) })}
            </p>
          ) : report.completeAndValid ? (
            <p className="text-xs font-medium text-success" role="status" data-testid={`${testId}-status`}>
              {t('statusAllMatched', { count: String(report.matchedCount) })}
            </p>
          ) : report.matchedCount > 0 ? (
            <p className="text-xs font-medium text-warning" role="status" data-testid={`${testId}-status`}>
              {t('statusPartial', {
                matched: String(report.matchedCount),
                missing: String(report.missingCount),
              })}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground" role="status" data-testid={`${testId}-status`}>
              {t('statusWaitingFiles', { total: String(report.entries.length) })}
            </p>
          )}

          {report.entries.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border" data-testid={`${testId}-list`}>
              {report.entries.map((entry) => (
                <li
                  key={`${entry.category}:${entry.name}:${entry.expectedSha256}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  data-testid={`${testId}-entry-${entry.status}`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{entry.name}</span>
                      <Badge variant="outline">{t(`categories.${entry.category}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-muted-foreground">
                      <span>
                        {t('expectedHash')}: {shortSha256(entry.expectedSha256)}
                      </span>
                      {entry.actualSha256 && entry.status === 'tampered' && (
                        <span className="text-destructive">
                          {t('actualHash')}: {shortSha256(entry.actualSha256)}
                        </span>
                      )}
                    </div>
                  </div>
                  <Badge
                    variant={
                      entry.status === 'matched'
                        ? 'success'
                        : entry.status === 'tampered'
                          ? 'destructive'
                          : 'secondary'
                    }
                  >
                    {t(`itemStatus.${entry.status}`)}
                  </Badge>
                </li>
              ))}
            </ul>
          )}

          {report.extraFiles.length > 0 && (
            <div className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 text-xs text-foreground">
              <p className="font-medium text-warning">
                {t('extraFilesTitle', { count: String(report.extraFiles.length) })}
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {report.extraFiles.map((extra) => (
                  <li key={`${extra.name}:${extra.actualSha256}`} className="truncate font-mono">
                    {extra.name} ({shortSha256(extra.actualSha256)})
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

function mergeUniqueFiles(existing: readonly File[], incoming: readonly File[]): File[] {
  const byName = new Map<string, File>();
  for (const f of existing) byName.set(f.name, f);
  for (const f of incoming) byName.set(f.name, f);
  return [...byName.values()];
}
