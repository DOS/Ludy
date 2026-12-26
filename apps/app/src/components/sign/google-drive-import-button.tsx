// SPDX-License-Identifier: AGPL-3.0-only
// Calm "Nhập từ Google Drive" button for eSign new-envelope and template upload flows (#10245, ADR-0025).
// Automatically hidden when getConfig().googlePicker is null ($0 self-host parity).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { getConfig } from '../../lib/auth.ts';
import {
  GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES,
  GOOGLE_PICKER_SIGN_DOCUMENT_MIME_TYPES,
  pickDriveFile,
  pickDriveFiles,
  type GooglePickedDriveFile,
} from '../../lib/google-picker.ts';
import {
  importSignFromGoogleDrive,
  type SignDriveImportCompletedResult,
} from '../../lib/sign-api.ts';

export function isGoogleNotConnectedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; data?: { code?: unknown } };
  return record.code === 'SIGN_GOOGLE_NOT_CONNECTED' || record.data?.code === 'SIGN_GOOGLE_NOT_CONNECTED';
}

export function readGooglePickerConfig() {
  if (typeof getConfig !== 'function') return null;
  try {
    return getConfig().googlePicker ?? null;
  } catch {
    return null;
  }
}

export function GoogleDriveImportButton({
  disabled = false,
  onImported,
  onError,
  testId = 'sign-google-drive-import-btn',
}: {
  disabled?: boolean;
  onImported: (result: SignDriveImportCompletedResult) => void;
  onError: (message: string) => void;
  testId?: string;
}) {
  const t = useTranslations('sign');
  const [busy, setBusy] = useState(false);
  const pickerConfig = readGooglePickerConfig();

  if (!pickerConfig) return null;

  const handleClick = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const picked = await pickDriveFile(pickerConfig, {
        mimeTypes: GOOGLE_PICKER_SIGN_DOCUMENT_MIME_TYPES,
      });
      if (picked.status === 'cancelled') return;
      if (picked.status === 'denied') {
        onError(t('driveImportDenied'));
        return;
      }
      if (picked.status === 'failed') {
        onError(t('driveImportPickerFailed'));
        return;
      }
      const imported = await importSignFromGoogleDrive(picked.fileId);
      onImported(imported);
    } catch (error) {
      if (isGoogleNotConnectedError(error)) {
        onError(t('driveImportNotConnected'));
      } else {
        onError(error instanceof Error && error.message ? error.message : t('driveImportPickerFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      loading={busy}
      disabled={disabled || busy}
      onClick={() => void handleClick()}
      className="min-h-11 shrink-0 text-xs"
      aria-label={t('driveImportButtonAria')}
      data-testid={testId}
    >
      {busy ? t('driveImportImporting') : t('driveImportButton')}
    </Button>
  );
}

export function GoogleDriveMultiPickButton({
  disabled = false,
  onPicked,
  onError,
  onBusyChange,
  testId = 'sign-google-drive-multi-pick-btn',
}: {
  disabled?: boolean;
  onPicked: (files: GooglePickedDriveFile[]) => void;
  onError: (message: string) => void;
  onBusyChange?: ((busy: boolean) => void) | undefined;
  testId?: string;
}) {
  const t = useTranslations('sign');
  const [busy, setBusy] = useState(false);
  const pickerConfig = readGooglePickerConfig();

  if (!pickerConfig) return null;

  const handleClick = async () => {
    if (busy || disabled) return;
    setBusy(true);
    onBusyChange?.(true);
    try {
      const picked = await pickDriveFiles(pickerConfig, {
        mimeTypes: GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES,
      });
      if (picked.status === 'cancelled') return;
      if (picked.status === 'denied') {
        onError(t('driveImportDenied'));
        return;
      }
      if (picked.status === 'failed') {
        onError(t('driveImportPickerFailed'));
        return;
      }
      onPicked(picked.files);
    } catch (error) {
      if (isGoogleNotConnectedError(error)) {
        onError(t('driveImportNotConnected'));
      } else {
        onError(error instanceof Error && error.message ? error.message : t('driveImportPickerFailed'));
      }
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      loading={busy}
      disabled={disabled || busy}
      onClick={() => void handleClick()}
      className="h-auto min-h-11 shrink-0 whitespace-normal [overflow-wrap:anywhere] sm:min-h-9"
      aria-label={t('driveMultiPickButtonAria')}
      data-testid={testId}
    >
      {busy ? t('driveMultiPicking') : t('driveMultiPickButton')}
    </Button>
  );
}
