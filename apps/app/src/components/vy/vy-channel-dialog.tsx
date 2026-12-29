// SPDX-License-Identifier: AGPL-3.0-only
// Accessible create, rename/edit, and archive dialogs for personal Vy topic channels (#13588, Refs #13271).
import { useEffect, useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  VY_CHANNEL_NAME_MAX_LEN,
  VY_CHANNEL_SCOPE_APPS,
  type VyChannelScopeApp,
  type VyChannelView,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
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
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../../lib/api.ts';
import { isImeComposing } from '../../lib/ime.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export interface VyChannelProjectOption {
  readonly id: string;
  readonly name: string;
}

export interface VyChannelFormValues {
  name: string;
  scopeApp: VyChannelScopeApp | null;
  scopeProjectId: string | null;
}

export interface VyChannelFormDialogProps {
  open: boolean;
  mode: 'create' | 'edit';
  channel?: VyChannelView | null | undefined;
  projects?: readonly VyChannelProjectOption[] | undefined;
  onOpenChange: (open: boolean) => void;
  onSubmit: (values: VyChannelFormValues) => Promise<void>;
}

export function VyChannelFormDialog({
  open,
  mode,
  channel = null,
  projects = [],
  onOpenChange,
  onSubmit,
}: VyChannelFormDialogProps) {
  const t = useTranslations('vyWorkspace.channels');
  const tc = useTranslations('common');
  const nameId = useId();
  const appId = useId();
  const projectId = useId();

  const [name, setName] = useState(channel?.name ?? '');
  const [scopeApp, setScopeApp] = useState<string>(channel?.scopeApp ?? '');
  const [scopeProjectId, setScopeProjectId] = useState<string>(channel?.scopeProjectId ?? '');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(mode === 'edit' ? (channel?.name ?? '') : '');
    setScopeApp(mode === 'edit' ? (channel?.scopeApp ?? '') : '');
    setScopeProjectId(mode === 'edit' ? (channel?.scopeProjectId ?? '') : '');
    setErrorText(null);
    setBusy(false);
  }, [open, mode, channel]);

  const trimmedName = name.trim();
  const unicodeLen = [...trimmedName].length;
  const nameInvalid = unicodeLen === 0 || unicodeLen > VY_CHANNEL_NAME_MAX_LEN;

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (busy) return;
    if (unicodeLen === 0) {
      setErrorText(t('errors.nameRequired'));
      return;
    }
    if (unicodeLen > VY_CHANNEL_NAME_MAX_LEN) {
      setErrorText(t('errors.nameTooLong', { max: String(VY_CHANNEL_NAME_MAX_LEN) }));
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await onSubmit({
        name: trimmedName,
        scopeApp: scopeApp ? (scopeApp as VyChannelScopeApp) : null,
        scopeProjectId: scopeProjectId || null,
      });
      onOpenChange(false);
    } catch (err) {
      setErrorText(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!isImeComposing(event)) {
        void handleSubmit();
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        closeLabel={tc('close')}
        data-testid={mode === 'create' ? 'vy-channel-create-dialog' : 'vy-channel-edit-dialog'}
        className="sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle>{mode === 'create' ? t('dialog.createTitle') : t('dialog.editTitle')}</DialogTitle>
          <DialogDescription>{t('dialog.description')}</DialogDescription>
        </DialogHeader>

        <form data-testid="vy-channel-form" onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>{t('dialog.nameLabel')}</Label>
            <Input
              id={nameId}
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={handleInputKeyDown}
              disabled={busy}
              maxLength={VY_CHANNEL_NAME_MAX_LEN * 2}
              aria-invalid={Boolean(errorText) || undefined}
              placeholder={t('dialog.namePlaceholder')}
              data-testid="vy-channel-name-input"
              className={cn(PHONE_TARGET)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={appId}>{t('dialog.scopeAppLabel')}</Label>
            <NativeSelect
              id={appId}
              value={scopeApp}
              onChange={(event) => setScopeApp(event.target.value)}
              disabled={busy}
              data-testid="vy-channel-scope-app-select"
              className="w-full [&_select]:appearance-none"
            >
              <NativeSelectOption value="">{t('dialog.scopeAppNone')}</NativeSelectOption>
              {VY_CHANNEL_SCOPE_APPS.map((appKey) => (
                <NativeSelectOption key={appKey} value={appKey}>
                  {t(`scopeApps.${appKey}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {projects.length > 0 || scopeProjectId ? (
            <div className="space-y-1.5">
              <Label htmlFor={projectId}>{t('dialog.scopeProjectLabel')}</Label>
              <NativeSelect
                id={projectId}
                value={scopeProjectId}
                onChange={(event) => setScopeProjectId(event.target.value)}
                disabled={busy}
                data-testid="vy-channel-scope-project-select"
                className="w-full [&_select]:appearance-none"
              >
                <NativeSelectOption value="">{t('dialog.scopeProjectNone')}</NativeSelectOption>
                {projects.map((project) => (
                  <NativeSelectOption key={project.id} value={project.id}>
                    {project.name}
                  </NativeSelectOption>
                ))}
                {scopeProjectId && !projects.some((p) => p.id === scopeProjectId) ? (
                  <NativeSelectOption value={scopeProjectId}>{t('dialog.scopeProjectCurrent')}</NativeSelectOption>
                ) : null}
              </NativeSelect>
            </div>
          ) : null}

          {errorText ? (
            <div data-testid="vy-channel-form-error">
              <ErrorText>{errorText}</ErrorText>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
              className={cn(PHONE_TARGET)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={busy || nameInvalid}
              data-testid="vy-channel-form-submit"
              className={cn(PHONE_TARGET)}
            >
              {busy
                ? t('dialog.saving')
                : mode === 'create'
                  ? t('dialog.createSubmit')
                  : t('dialog.editSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface VyChannelArchiveDialogProps {
  channel: VyChannelView | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (channelId: string) => Promise<void>;
}

export function VyChannelArchiveDialog({
  channel,
  onOpenChange,
  onConfirm,
}: VyChannelArchiveDialogProps) {
  const t = useTranslations('vyWorkspace.channels');
  const tc = useTranslations('common');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (channel) {
      setErrorText(null);
      setBusy(false);
    }
  }, [channel]);

  const handleConfirm = async () => {
    if (!channel || busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await onConfirm(channel.id);
      onOpenChange(false);
    } catch (err) {
      setErrorText(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={channel !== null} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        variant="destructive"
        closeLabel={tc('close')}
        data-testid="vy-channel-archive-dialog"
        className="sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle>{t('archiveDialog.title', { name: channel?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('archiveDialog.description')}</DialogDescription>
        </DialogHeader>

        {errorText ? (
          <div data-testid="vy-channel-archive-error">
            <ErrorText>{errorText}</ErrorText>
          </div>
        ) : null}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
            className={cn(PHONE_TARGET)}
          >
            {tc('cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void handleConfirm()}
            data-testid="vy-channel-archive-confirm"
            className={cn(PHONE_TARGET)}
          >
            {busy ? t('archiveDialog.archiving') : t('archiveDialog.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
