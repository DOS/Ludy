// SPDX-License-Identifier: AGPL-3.0-only
// Circular channel profile avatar with a corner platform brand logo badge (#9013).
// Renders the verified synced raster photo when present, gracefully falling back to deterministic
// initials on missing/broken images, using semantic @ludy/ui tokens only.
import { useState } from 'react';
import { cn } from '@ludy/ui/lib/utils';
import { ChannelCornerBadge, customerInitials, toneForName } from './conversation-avatar.tsx';

export interface ChannelAvatarProps {
  name: string;
  provider: string;
  avatarDataUrl?: string | null | undefined;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  // For a long list: the browser decodes the picture when the row comes near the screen.
  loading?: 'lazy' | 'eager' | undefined;
}

const AVATAR_SIZE: Record<NonNullable<ChannelAvatarProps['size']>, string> = {
  sm: 'size-8 text-xs',
  md: 'size-10 text-sm',
  lg: 'size-12 text-base',
};

const BADGE_SIZE: Record<NonNullable<ChannelAvatarProps['size']>, string> = {
  sm: 'size-4 ring-2 ring-card',
  md: 'size-4.5 ring-2 ring-card',
  lg: 'size-5 ring-2 ring-card',
};

export function ChannelAvatar({
  name,
  provider,
  avatarDataUrl,
  size = 'md',
  className,
  loading,
}: ChannelAvatarProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(avatarDataUrl) && failedUrl !== avatarDataUrl;

  return (
    <span
      aria-hidden="true"
      data-slot="channel-avatar"
      className={cn('relative inline-flex shrink-0 select-none', className)}
    >
      <span
        className={cn(
          'inline-flex items-center justify-center overflow-hidden rounded-full',
          AVATAR_SIZE[size],
          showImage ? 'bg-muted ring-1 ring-inset ring-border' : cn('font-semibold tracking-tight', toneForName(name)),
        )}
      >
        {showImage ? (
          <img
            src={avatarDataUrl ?? undefined}
            alt=""
            className="size-full rounded-full object-cover"
            loading={loading}
            onError={() => setFailedUrl(avatarDataUrl ?? null)}
          />
        ) : (
          customerInitials(name)
        )}
      </span>
      <span className="pointer-events-none absolute -right-0.5 -bottom-0.5 flex" data-slot="channel-avatar-badge">
        <ChannelCornerBadge provider={provider} className={BADGE_SIZE[size]} />
      </span>
    </span>
  );
}
