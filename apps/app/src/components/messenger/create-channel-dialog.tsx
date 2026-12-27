// SPDX-License-Identifier: AGPL-3.0-only
// Accessible Create Channel dialog for Ludy Messenger (#9639, Refs #9274).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerChannelView, MessengerObjectType } from '@ludy/kernel-contract';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { normalizeChannelNameKey } from '../../lib/messenger.ts';
import { toast } from '../../lib/toast.ts';

export interface CreateChannelDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (channel: MessengerChannelView) => void;
  existingChannels?: readonly MessengerChannelView[] | undefined;
  objectType?: MessengerObjectType | undefined;
  objectId?: string | undefined;
}

export function CreateChannelDialog({
  open,
  onOpenChange,
  onCreated,
  existingChannels = [],
  objectType,
  objectId,
}: CreateChannelDialogProps) {
  const t = useTranslations('messenger.createDialog');
  const nameId = useId();
  const descId = useId();
  const [name, setName] = useState('');
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const privateOnly = objectType === 'hr_leave_request';
  const [kind, setKind] = useState<'public' | 'private'>(privateOnly ? 'private' : 'public');
  useEffect(() => {
    setKind(privateOnly ? 'private' : 'public');
  }, [privateOnly]);
  useEffect(() => {
    if (!open) setDuplicateError(null);
  }, [open]);
  const effectiveKind: 'public' | 'private' = privateOnly ? 'private' : kind;
  const [description, setDescription] = useState('');

  const create = useMutation(
    orpc.messenger.channelCreate.mutationOptions({
      onSuccess: async (created) => {
        toast(t('createdToast', { name: created.name }), 'success');
        setName('');
        setDuplicateError(null);
        setKind('public');
        setDescription('');
        onOpenChange(false);
        await queryClient.invalidateQueries({
          predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.channelList',
        });
        onCreated(created);
      },
    }),
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || create.isPending) return;
    if (!objectType) {
      const candidateKey = normalizeChannelNameKey(trimmed);
      const duplicate = existingChannels.find(
        (ch) =>
          ch.archivedAt === null &&
          ch.kind !== 'dm' &&
          ch.objectType === null &&
          normalizeChannelNameKey(ch.name) === candidateKey,
      );
      if (duplicate) {
        setDuplicateError(t('duplicateNameError', { name: duplicate.name }));
        return;
      }
    }
    setDuplicateError(null);
    create.mutate({
      name: trimmed,
      kind: effectiveKind,
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(objectType && objectId ? { objectType, objectId } : {}),
      idempotencyKey:
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `ch-${Date.now()}`,
    });
  };

  const serverErrorText = create.error
    ? (create.error as { code?: unknown }).code === 'CONFLICT'
      ? t('duplicateNameConflict')
      : errorMessage(create.error)
    : null;
  const visibleError = duplicateError ?? serverErrorText;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t('cancel')}>
        <div data-testid="messenger-create-channel-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>{t('nameLabel')}</Label>
            <Input
              id={nameId}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (duplicateError) setDuplicateError(null);
                if (create.error) create.reset();
              }}
              placeholder={t('namePlaceholder')}
              maxLength={120}
              required
              autoFocus
              className="min-h-11 md:min-h-9"
              data-testid="messenger-create-channel-name"
            />
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">{t('kindLabel')}</legend>
            {!privateOnly && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm hover:bg-muted/40 motion-reduce:transition-none md:min-h-9">
                <input
                  type="radio"
                  name="channel-kind"
                  value="public"
                  checked={effectiveKind === 'public'}
                  onChange={() => setKind('public')}
                  className="size-4 accent-primary"
                />
                <span>{t('kindPublic')}</span>
              </label>
            )}
            <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm hover:bg-muted/40 motion-reduce:transition-none md:min-h-9">
              <input
                type="radio"
                name="channel-kind"
                value="private"
                checked={effectiveKind === 'private'}
                onChange={() => setKind('private')}
                className="size-4 accent-primary"
              />
              <span>{t('kindPrivate')}</span>
            </label>
          </fieldset>

          <div className="space-y-1.5">
            <Label htmlFor={descId}>{t('descriptionLabel')}</Label>
            <Textarea
              id={descId}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('descriptionPlaceholder')}
              maxLength={500}
              rows={2}
            />
          </div>

          {visibleError ? <ErrorText>{visibleError}</ErrorText> : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={create.isPending}
              className="min-h-11 md:min-h-9"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              loading={create.isPending}
              disabled={!name.trim() || create.isPending}
              className="min-h-11 md:min-h-9"
              data-testid="messenger-create-channel-submit"
            >
              {create.isPending ? t('creating') : t('submit')}
            </Button>
          </DialogFooter>
        </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}
