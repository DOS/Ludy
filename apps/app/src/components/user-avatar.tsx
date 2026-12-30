// SPDX-License-Identifier: AGPL-3.0-only
// Reusable circular user profile avatar (#13783) with authenticated org-scoped raster loading
// and instant rounded initials fallback using semantic @ludy/ui theme tokens.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { cn } from '@ludy/ui/lib/utils';
import { fetchMemberAvatar } from '../lib/api.ts';
import { humanInitials } from '../lib/messenger-mentions.ts';
import { toneForName } from './conversation-avatar.tsx';

export type UserAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const SIZE_CLASSES: Record<UserAvatarSize, string> = {
  xs: 'size-6 text-xs',
  sm: 'size-8 text-xs',
  md: 'size-9 text-xs',
  lg: 'size-10 text-sm',
  xl: 'size-14 text-base',
};

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function UserAvatar({
  userId,
  orgSlug,
  avatarFileId,
  name,
  size = 'md',
  className,
}: {
  userId?: string | null | undefined;
  orgSlug?: string | null | undefined;
  avatarFileId?: string | null | undefined;
  name: string;
  size?: UserAvatarSize;
  className?: string;
}) {
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const canFetch = Boolean(userId && orgSlug && avatarFileId);
  const avatarQuery = useQuery({
    queryKey: ['member-avatar', orgSlug ?? '', userId ?? '', avatarFileId ?? ''],
    queryFn: () => fetchMemberAvatar(orgSlug!, userId!),
    enabled: canFetch,
    staleTime: 5 * 60_000,
    retry: false,
  });

  useEffect(() => {
    const blob = avatarQuery.data;
    if (!canFetch || !blob || !ALLOWED_IMAGE_TYPES.has(blob.type)) {
      setEntry(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setEntry({ blob, url });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [avatarQuery.data, canFetch]);

  const activeUrl =
    canFetch && avatarQuery.data && entry?.blob === avatarQuery.data && entry.url !== failedUrl
      ? entry.url
      : null;
  const initials = humanInitials(name || '?');

  return (
    <span
      aria-hidden="true"
      data-slot="user-avatar"
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-semibold tracking-tight',
        SIZE_CLASSES[size],
        activeUrl ? 'bg-muted ring-1 ring-inset ring-border' : toneForName(name || '?'),
        className,
      )}
    >
      {activeUrl ? (
        <img
          src={activeUrl}
          alt=""
          aria-hidden="true"
          className="size-full object-cover"
          onError={() => setFailedUrl(activeUrl)}
        />
      ) : (
        initials
      )}
    </span>
  );
}
