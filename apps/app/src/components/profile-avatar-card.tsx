// SPDX-License-Identifier: AGPL-3.0-only
// Compact self-service profile avatar upload/remove card for Account Settings (#13783).
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { MAX_USER_AVATAR_BYTES, USER_AVATAR_TYPES } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { deleteMyAvatar, errorMessage, orpc, queryClient, uploadMyAvatar } from '../lib/api.ts';
import { InfoTip } from './info-tip.tsx';
import { ErrorText } from './ui.tsx';
import { UserAvatar } from './user-avatar.tsx';

const ACCEPT_ATTR = USER_AVATAR_TYPES.join(',');

export function ProfileAvatarCard({
  orgSlug,
  userId,
  displayName,
  email,
  avatarFileId,
}: {
  orgSlug: string;
  userId: string;
  displayName: string | null;
  email: string;
  avatarFileId: string | null;
}) {
  const t = useTranslations('settings.profileAvatar');
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [errorState, setErrorState] = useState<
    { kind: 'local'; key: 'invalidType' | 'tooLarge' } | { kind: 'api'; error: unknown } | null
  >(null);
  const [statusKey, setStatusKey] = useState<'updated' | 'removed' | null>(null);

  const labelName = displayName?.trim() || email;

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.org.get.key() });
    await queryClient.invalidateQueries({ queryKey: ['member-avatar', orgSlug, userId] });
  };

  const upload = useMutation({
    mutationFn: (file: File) => uploadMyAvatar(orgSlug, file),
    onSuccess: async () => {
      setErrorState(null);
      setStatusKey('updated');
      if (fileRef.current) fileRef.current.value = '';
      await refresh();
    },
    onError: (err) => {
      setStatusKey(null);
      setErrorState({ kind: 'api', error: err });
      if (fileRef.current) fileRef.current.value = '';
    },
  });

  const remove = useMutation({
    mutationFn: () => deleteMyAvatar(orgSlug),
    onSuccess: async () => {
      setErrorState(null);
      setStatusKey('removed');
      await refresh();
    },
    onError: (err) => {
      setStatusKey(null);
      setErrorState({ kind: 'api', error: err });
    },
  });

  const busy = upload.isPending || remove.isPending;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.type && !(USER_AVATAR_TYPES as readonly string[]).includes(file.type)) {
      setStatusKey(null);
      setErrorState({ kind: 'local', key: 'invalidType' });
      event.target.value = '';
      return;
    }
    if (file.size < 1 || file.size > MAX_USER_AVATAR_BYTES) {
      setStatusKey(null);
      setErrorState({ kind: 'local', key: 'tooLarge' });
      event.target.value = '';
      return;
    }
    setErrorState(null);
    setStatusKey(null);
    upload.mutate(file);
  };

  const visibleError = errorState
    ? errorState.kind === 'local'
      ? t(errorState.key)
      : errorMessage(errorState.error)
    : null;

  return (
    <Card padding="md" className="block min-w-0 p-5" data-testid="profile-avatar-card">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          <UserAvatar
            userId={userId}
            orgSlug={orgSlug}
            avatarFileId={avatarFileId}
            name={labelName}
            size="xl"
          />
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5">
              <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
              <InfoTip label={t('title')}>
                <p>{t('hint')}</p>
              </InfoTip>
            </div>
            <p className="truncate text-sm text-foreground">{labelName}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            id={inputId}
            type="file"
            accept={ACCEPT_ATTR}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            disabled={busy}
            onChange={handleFileChange}
          />
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="min-h-11"
            loading={upload.isPending}
            disabled={busy}
            onClick={() => fileRef.current?.click()}
            data-testid="profile-avatar-upload"
          >
            {avatarFileId ? t('change') : t('upload')}
          </Button>
          {avatarFileId && (
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="min-h-11"
              loading={remove.isPending}
              disabled={busy}
              onClick={() => remove.mutate()}
              data-testid="profile-avatar-remove"
            >
              {t('remove')}
            </Button>
          )}
        </div>
      </div>
      {statusKey && (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {t(statusKey)}
        </p>
      )}
      {visibleError && (
        <div className="mt-2">
          <ErrorText>{visibleError}</ErrorText>
        </div>
      )}
    </Card>
  );
}
