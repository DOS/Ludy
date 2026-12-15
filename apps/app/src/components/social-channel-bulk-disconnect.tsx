// SPDX-License-Identifier: AGPL-3.0-only
// Search bar (when >= 6 channels), multi-select toolbar, 44 px card checkboxes, and @ludy/ui Dialog
// confirmation for bulk-disconnecting channels on /social/channels (#9012).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { client, errorMessage, queryClient } from '../lib/api.ts';
import { providerName } from '../lib/social.ts';
import { ErrorText } from './ui.tsx';

export interface BulkChannelTarget {
  id: string;
  displayName: string;
  provider: string;
}

export interface BulkDisconnectResult {
  disconnected: Array<{ id: string; displayName: string }>;
  skippedTelegram: Array<{ id: string; displayName: string }>;
  failed: Array<{ id: string; displayName: string; error: unknown }>;
}

const DIALOG_NAME_PREVIEW_LIMIT = 8;

export function filterChannels<T extends { displayName: string; provider: string }>(channels: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...channels];
  return channels.filter(
    (c) => c.displayName.toLowerCase().includes(needle) || providerName(c.provider).toLowerCase().includes(needle),
  );
}

export async function executeBulkDisconnect(
  targets: readonly { id: string; displayName: string }[],
  idempotencyKeys: ReadonlyMap<string, string>,
  disconnectFn: (input: { connectionId: string; idempotencyKey: string }) => Promise<unknown>,
): Promise<BulkDisconnectResult> {
  const disconnected: BulkDisconnectResult['disconnected'] = [];
  const skippedTelegram: BulkDisconnectResult['skippedTelegram'] = [];
  const failed: BulkDisconnectResult['failed'] = [];
  for (const target of targets) {
    const idempotencyKey = idempotencyKeys.get(target.id) ?? crypto.randomUUID();
    try {
      await disconnectFn({ connectionId: target.id, idempotencyKey });
      disconnected.push({ id: target.id, displayName: target.displayName });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'CHAT_IS_ON') {
        skippedTelegram.push({ id: target.id, displayName: target.displayName });
      } else {
        failed.push({ id: target.id, displayName: target.displayName, error });
      }
    }
  }
  return { disconnected, skippedTelegram, failed };
}

export function ChannelBulkCheckbox({
  connectionId,
  displayName,
  checked,
  onToggle,
}: {
  connectionId: string;
  displayName: string;
  checked: boolean;
  onToggle: (id: string, checked: boolean) => void;
}) {
  const t = useTranslations('social');
  return (
    <label className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg hover:bg-muted/50">
      <Checkbox
        checked={checked}
        aria-label={t('bulkDisconnect.selectChannel', { name: displayName })}
        data-testid={`channel-bulk-checkbox-${connectionId}`}
        onCheckedChange={(next) => onToggle(connectionId, next === true)}
      />
    </label>
  );
}

export function ChannelBulkToolbar({
  connectedCount,
  visibleCount,
  isAdmin,
  search,
  onSearchChange,
  selecting,
  onToggleSelecting,
  selectedCount,
  onSelectAllVisible,
  onClearSelection,
  onRequestDisconnect,
  result,
  onDismissResult,
}: {
  connectedCount: number;
  visibleCount: number;
  isAdmin: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  selecting: boolean;
  onToggleSelecting: () => void;
  selectedCount: number;
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  onRequestDisconnect: () => void;
  result: BulkDisconnectResult | null;
  onDismissResult: () => void;
}) {
  const t = useTranslations('social');
  const showSearch = connectedCount >= 6;
  const showBulkToggle = isAdmin && connectedCount > 1;
  if (!showSearch && !showBulkToggle && !result) return null;

  return (
    <div className="space-y-3">
      {(showSearch || showBulkToggle) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {showSearch ? (
            <div className="min-w-0 flex-1 sm:max-w-sm">
              <Input
                type="search"
                value={search}
                onChange={(e) => onSearchChange(e.target.value)}
                placeholder={t('bulkDisconnect.searchPlaceholder')}
                aria-label={t('bulkDisconnect.searchLabel')}
                data-testid="channels-search-input"
              />
            </div>
          ) : (
            <span />
          )}
          {showBulkToggle && (
            <Button
              type="button"
              variant={selecting ? 'secondary' : 'outline'}
              size="sm"
              className="shrink-0 max-md:min-h-11"
              onClick={onToggleSelecting}
              data-testid="channels-bulk-select-toggle"
            >
              {t(selecting ? 'bulkDisconnect.done' : 'bulkDisconnect.toggle')}
            </Button>
          )}
        </div>
      )}

      {isAdmin && selecting && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2"
          data-testid="channels-bulk-toolbar"
        >
          <span className="text-sm font-medium text-foreground" data-testid="channels-bulk-count">
            {t('bulkDisconnect.selectedCount', { count: selectedCount })}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              disabled={visibleCount === 0}
              onClick={onSelectAllVisible}
              data-testid="channels-bulk-select-all"
            >
              {t('bulkDisconnect.selectAllVisible')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              disabled={selectedCount === 0}
              onClick={onClearSelection}
              data-testid="channels-bulk-clear"
            >
              {t('bulkDisconnect.clear')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="max-md:min-h-11"
              disabled={selectedCount === 0}
              onClick={onRequestDisconnect}
              data-testid="channels-bulk-disconnect-button"
            >
              {t('bulkDisconnect.action', { count: selectedCount })}
            </Button>
          </div>
        </div>
      )}

      {result && (
        <div className="space-y-2" data-testid="channels-bulk-result">
          {result.disconnected.length > 0 && (
            <Alert className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-foreground">{t('bulkDisconnect.resultSuccess', { count: result.disconnected.length })}</p>
              <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={onDismissResult}>
                {t('bulkDisconnect.dismiss')}
              </Button>
            </Alert>
          )}
          {result.skippedTelegram.length > 0 && (
            <Alert className="flex flex-wrap items-center justify-between gap-2 border-warning/40 bg-warning/10">
              <p className="text-sm text-foreground">
                {t('bulkDisconnect.resultTelegramSkipped', {
                  count: result.skippedTelegram.length,
                  names: result.skippedTelegram.map((c) => c.displayName).join(', '),
                })}
              </p>
              {result.disconnected.length === 0 && (
                <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={onDismissResult}>
                  {t('bulkDisconnect.dismiss')}
                </Button>
              )}
            </Alert>
          )}
          {result.failed.length > 0 && (
            <div className="space-y-2">
              <ErrorText>
                {t('bulkDisconnect.resultFailed', {
                  count: result.failed.length,
                  names: result.failed.map((c) => `${c.displayName} (${errorMessage(c.error)})`).join(', '),
                })}
              </ErrorText>
              {result.disconnected.length === 0 && result.skippedTelegram.length === 0 && (
                <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={onDismissResult}>
                  {t('bulkDisconnect.dismiss')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChannelBulkDisconnectDialog({
  open,
  targets,
  onOpenChange,
  onComplete,
}: {
  open: boolean;
  targets: readonly BulkChannelTarget[];
  onOpenChange: (open: boolean) => void;
  onComplete: (result: BulkDisconnectResult) => void;
}) {
  const t = useTranslations('social');
  const tCommon = useTranslations('common');
  const idempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const [localError, setLocalError] = useState<unknown>(null);

  useEffect(() => {
    if (!open) {
      idempotencyKeysRef.current = new Map();
      setLocalError(null);
      return;
    }
    const next = new Map<string, string>();
    for (const target of targets) {
      next.set(target.id, idempotencyKeysRef.current.get(target.id) ?? crypto.randomUUID());
    }
    idempotencyKeysRef.current = next;
  }, [open, targets]);

  const bulk = useMutation({
    mutationFn: () =>
      executeBulkDisconnect(
        targets,
        idempotencyKeysRef.current,
        (input) => client.channels.disconnect(input),
      ),
    onSuccess: (result) => {
      onComplete(result);
      onOpenChange(false);
      void queryClient.invalidateQueries();
    },
    onError: (err) => setLocalError(err),
  });

  const preview = targets.slice(0, DIALOG_NAME_PREVIEW_LIMIT);
  const remaining = targets.length - preview.length;

  return (
    <Dialog open={open} onOpenChange={(next) => !bulk.isPending && onOpenChange(next)}>
      <DialogContent variant="destructive" closeLabel={tCommon('close')} data-testid="channels-bulk-disconnect-dialog">
        <DialogHeader>
          <DialogTitle>{t('bulkDisconnect.dialogTitle', { count: targets.length })}</DialogTitle>
          <DialogDescription>{t('bulkDisconnect.dialogHint')}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 text-sm text-foreground">
          {preview.map((target) => (
            <li key={target.id} className="truncate">
              {target.displayName} ({providerName(target.provider)})
            </li>
          ))}
          {remaining > 0 && <li className="text-muted-foreground">{t('bulkDisconnect.dialogMore', { count: remaining })}</li>}
        </ul>
        {localError != null && <ErrorText>{errorMessage(localError)}</ErrorText>}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            className="max-md:min-h-11"
            disabled={bulk.isPending}
            onClick={() => onOpenChange(false)}
            data-testid="channels-bulk-disconnect-cancel"
          >
            {t('bulkDisconnect.dialogCancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="max-md:min-h-11"
            loading={bulk.isPending}
            disabled={targets.length === 0}
            onClick={() => bulk.mutate()}
            data-testid="channels-bulk-disconnect-confirm"
          >
            {t('bulkDisconnect.dialogConfirm', { count: targets.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
