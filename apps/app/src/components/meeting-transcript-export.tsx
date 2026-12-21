// SPDX-License-Identifier: AGPL-3.0-only
// "Tải bản ghi lời về" on a meeting's transcript card (#4817, #10880): the lines the reader sees, as plain text, SRT captions, or Word document. The file is built on the server under the
// transcript's own reader rule (meetings.transcript.download, a sensitive read that leaves an audit row), so a redacted value is not in it; this only asks, fences completions against
// cross-meeting/cross-org switches and unmounts, sanitizes filenames, and saves what comes back. No AI.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  TRANSCRIPT_EXPORT_FORMATS,
  TRANSCRIPT_EXPORT_NAME_MAX,
  type TranscriptExportFormat,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// C0/C1 controls (Cc), bidi/zero-width/format chars (Cf), lone UTF-16 surrogates (Cs), line/paragraph separators (Zl/Zp),
// invisible filler chars, Unicode Tags (U+E0000..U+E007F), and POSIX/Windows path separators (/ and \).
const UNSAFE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}\\/]+/gu;

const MAX_EXPORT_FILENAME_LENGTH = TRANSCRIPT_EXPORT_NAME_MAX + 8;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function safeFormatOf(format: TranscriptExportFormat): TranscriptExportFormat {
  return format === 'txt' || format === 'srt' || format === 'docx' ? format : 'txt';
}

function truncateCodePoints(value: string, maxUtf16Length: number): string {
  if (maxUtf16Length <= 0) return '';
  let cut = '';
  for (const ch of Array.from(value)) {
    if (cut.length + ch.length > maxUtf16Length) break;
    cut += ch;
  }
  return cut;
}

/**
 * Sanitizes a server-returned transcript filename before passing it to `saveBase64File` and the `aria-live` status banner:
 * strips C0/C1 controls, `\p{Cf}` bidi/zero-width/format characters, Unicode Tags, lone UTF-16 surrogates, and path
 * separators (`/` and `\`), normalizes Vietnamese characters to NFC, enforces the requested `.txt`/`.srt`/`.docx`
 * extension, neutralizes Windows reserved device names, caps length without splitting surrogate pairs, and falls back
 * to `transcript.<ext>` when empty.
 */
export function sanitizeTranscriptExportFilename(
  rawFilename: unknown,
  format: TranscriptExportFormat,
): string {
  const safeFormat = safeFormatOf(format);
  const expectedSuffix = `.${safeFormat}`;
  const fallback = `transcript${expectedSuffix}`;
  if (typeof rawFilename !== 'string') return fallback;

  const normalized = rawFilename
    .replace(UNSAFE_FILENAME_CHARS_RE, '')
    .normalize('NFC')
    .replace(UNSAFE_FILENAME_CHARS_RE, '')
    .replace(/\s+/gu, ' ')
    .replace(/^[.\s]+|[.\s]+$/gu, '');

  if (normalized === '') return fallback;

  let stem = normalized.toLowerCase().endsWith(expectedSuffix)
    ? normalized.slice(0, -expectedSuffix.length).replace(/^[.\s]+|[.\s]+$/gu, '')
    : normalized;
  if (stem === '') return fallback;

  const leadingSegment = stem.split('.')[0]?.trim() ?? '';
  if (WINDOWS_RESERVED_BASENAME_RE.test(leadingSegment)) {
    stem = `_${stem}`;
  }

  const stemBudget = MAX_EXPORT_FILENAME_LENGTH - expectedSuffix.length;
  const cutStem =
    stem.length > stemBudget
      ? truncateCodePoints(stem, stemBudget).replace(/^[.\s]+|[.\s]+$/gu, '')
      : stem;
  return cutStem === '' ? fallback : `${cutStem}${expectedSuffix}`;
}

function currentOrgOf(): string {
  try {
    const slug = typeof getCurrentOrg === 'function' ? getCurrentOrg() : null;
    return typeof slug === 'string' ? slug : '';
  } catch {
    return '';
  }
}

function scopeOf(meetingId: string, orgScope: string): string {
  return `${orgScope}\0${meetingId}`;
}

interface ExportMutationVars {
  format: TranscriptExportFormat;
  targetMeetingId: string;
  orgScope: string;
  scopeKey: string;
  epoch: number;
}

type ExportStatus =
  | { kind: 'downloading'; format: TranscriptExportFormat }
  | { kind: 'downloaded'; format: TranscriptExportFormat; filename: string };

type ExportFailure =
  | { kind: 'save' }
  | { kind: 'rpc'; error: unknown };

interface ExportState {
  scopeKey: string;
  epoch: number;
  pendingFormat: TranscriptExportFormat | null;
  status: ExportStatus | null;
  failure: ExportFailure | null;
}

export function TranscriptExport({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.transcript.export');
  const tCommon = useTranslations('common');
  const hintsId = useId();
  const activeOrg = currentOrgOf();
  const scopeKey = scopeOf(meetingId, activeOrg);

  const [exportState, setExportState] = useState<ExportState | null>(null);

  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;
  const activeScopeRef = useRef(scopeKey);
  const requestEpochRef = useRef(0);
  const inFlightRef = useRef(false);

  const isCurrentAttempt = (vars: ExportMutationVars): boolean =>
    mountedRef.current &&
    vars.epoch === requestEpochRef.current &&
    vars.scopeKey === activeScopeRef.current &&
    vars.targetMeetingId === latestMeetingIdRef.current &&
    vars.orgScope === currentOrgOf();

  const download = useMutation({
    mutationFn: async (vars: ExportMutationVars) =>
      orpc.meetings.transcript.download.call({ meetingId: vars.targetMeetingId, format: vars.format }),
    onSuccess: (file, vars) => {
      if (!isCurrentAttempt(vars)) return;
      const safeFilename = sanitizeTranscriptExportFilename(file.filename, vars.format);
      try {
        saveBase64File({ ...file, filename: safeFilename });
      } catch {
        if (!isCurrentAttempt(vars)) return;
        setExportState({
          scopeKey: vars.scopeKey,
          epoch: vars.epoch,
          pendingFormat: null,
          status: null,
          failure: { kind: 'save' },
        });
        return;
      }
      if (!isCurrentAttempt(vars)) return;
      setExportState({
        scopeKey: vars.scopeKey,
        epoch: vars.epoch,
        pendingFormat: null,
        status: { kind: 'downloaded', format: vars.format, filename: safeFilename },
        failure: null,
      });
    },
    onError: (error, vars) => {
      if (!isCurrentAttempt(vars)) return;
      setExportState({
        scopeKey: vars.scopeKey,
        epoch: vars.epoch,
        pendingFormat: null,
        status: null,
        failure: { kind: 'rpc', error },
      });
    },
    onSettled: (_data, _error, vars) => {
      const sameAttempt =
        vars.epoch === requestEpochRef.current &&
        vars.scopeKey === activeScopeRef.current &&
        vars.targetMeetingId === latestMeetingIdRef.current;
      if (!sameAttempt) return;
      inFlightRef.current = false;
      if (!mountedRef.current) return;
      if (vars.orgScope !== currentOrgOf()) {
        setExportState((prev) =>
          prev && prev.scopeKey === vars.scopeKey && prev.epoch === vars.epoch ? null : prev,
        );
        return;
      }
      setExportState((prev) =>
        prev && prev.scopeKey === vars.scopeKey && prev.epoch === vars.epoch && prev.pendingFormat !== null
          ? { ...prev, pendingFormat: null }
          : prev,
      );
    },
  });

  const resetDownloadRef = useRef(download.reset);
  useEffect(() => {
    resetDownloadRef.current = download.reset;
  }, [download.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeScopeRef.current === scopeKey) return;
    activeScopeRef.current = scopeKey;
    requestEpochRef.current += 1;
    inFlightRef.current = false;
    setExportState(null);
    resetDownloadRef.current();
  }, [scopeKey]);

  const handleExport = (format: TranscriptExportFormat) => {
    if (!mountedRef.current) return;
    const reqOrg = currentOrgOf();
    const reqScope = scopeOf(meetingId, reqOrg);
    latestMeetingIdRef.current = meetingId;
    if (activeScopeRef.current !== reqScope) {
      activeScopeRef.current = reqScope;
      requestEpochRef.current += 1;
      inFlightRef.current = false;
    }
    if (inFlightRef.current) return;
    const reqEpoch = requestEpochRef.current + 1;
    requestEpochRef.current = reqEpoch;
    inFlightRef.current = true;
    setExportState({
      scopeKey: reqScope,
      epoch: reqEpoch,
      pendingFormat: format,
      status: { kind: 'downloading', format },
      failure: null,
    });
    download.mutate({
      format,
      targetMeetingId: meetingId,
      orgScope: reqOrg,
      scopeKey: reqScope,
      epoch: reqEpoch,
    });
  };

  const activeState = exportState !== null && exportState.scopeKey === scopeKey ? exportState : null;
  const pendingCurrent =
    activeState?.pendingFormat !== null && activeState?.pendingFormat !== undefined
      ? { format: activeState.pendingFormat }
      : null;
  const statusMessage =
    activeState?.status?.kind === 'downloading'
      ? t('downloading', { format: t(activeState.status.format) })
      : activeState?.status?.kind === 'downloaded'
        ? t('downloaded', { format: t(activeState.status.format), filename: activeState.status.filename })
        : '';
  const failureMessage =
    activeState?.failure === null || activeState?.failure === undefined
      ? null
      : activeState.failure.kind === 'save'
        ? tCommon('error')
        : errorMessage(activeState.failure.error) || tCommon('error');

  return (
    <div
      className="space-y-1.5"
      role="group"
      aria-label={t('label')}
      aria-describedby={hintsId}
      data-testid="transcript-export"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('label')}</span>
        {TRANSCRIPT_EXPORT_FORMATS.map((format) => (
          <Button
            key={format}
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={pendingCurrent?.format === format}
            aria-busy={pendingCurrent?.format === format}
            disabled={pendingCurrent !== null}
            onClick={() => handleExport(format)}
            data-testid={`transcript-export-${format}`}
          >
            {t(format)}
          </Button>
        ))}
      </div>
      <p id={hintsId} className="text-xs text-muted-foreground" data-testid="transcript-export-hints">
        {t('formatHints')}
      </p>
      <p className="text-xs text-muted-foreground">{t('note')}</p>
      <p
        role="status"
        aria-live="polite"
        className="text-xs text-muted-foreground empty:hidden"
        data-testid="transcript-export-status"
      >
        {statusMessage}
      </p>
      {failureMessage !== null && <ErrorText>{failureMessage}</ErrorText>}
    </div>
  );
}
