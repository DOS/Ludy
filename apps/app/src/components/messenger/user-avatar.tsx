// SPDX-License-Identifier: AGPL-3.0-only
// Reusable avatar component for Ludy Messenger (#13782, #13882):
// reuses apps/app/src/components/user-avatar.tsx for authenticated org-scoped member photos (#13783),
// supports safe avatarUrl/avatarDataUrl, and keeps deterministic semantic initials fallback.
import { useEffect, useState } from 'react';
import type { MessengerCoworkerKey } from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { coworkerAvatarTone, coworkerInitial, humanInitials } from '../../lib/messenger-mentions.ts';
import { UserAvatar as MemberBlobAvatar } from '../user-avatar.tsx';

const AVATAR_TONES = [
  'border border-primary/30 bg-primary/15 text-primary',
  'border border-success/35 bg-success/15 text-success',
  'border border-proposal/35 bg-proposal/15 text-proposal',
  'border border-brand-spark/35 bg-brand-spark/15 text-brand-spark',
  'border border-link/30 bg-link/15 text-link',
  'border border-warning/40 bg-warning/15 text-foreground',
] as const;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

/** Accepts only http(s), single-slash relative paths, or safe raster base64 data URLs. */
export function sanitizeAvatarSrc(src: string | null | undefined): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (trimmed.length === 0) return null;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return trimmed;
  } catch {
    return null;
  }
  return null;
}

function hashSeed(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export type UserAvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export type UserAvatarRounded = 'md' | 'lg' | 'xl' | '2xl' | 'full';

const SIZE_CLASSES: Record<UserAvatarSize, string> = {
  xs: 'size-[22px] text-xs',
  sm: 'size-7 text-xs',
  md: 'size-9 text-xs',
  lg: 'size-[52px] text-base',
  xl: 'size-24 text-2xl',
};

const ROUNDED_CLASSES: Record<UserAvatarRounded, string> = {
  md: 'rounded-md',
  lg: 'rounded-lg',
  xl: 'rounded-xl',
  '2xl': 'rounded-2xl',
  full: 'rounded-full',
};

const DOT_CLASSES: Record<UserAvatarSize, string> = {
  xs: 'size-1.5 border',
  sm: 'size-2 border',
  md: 'size-2.5 border-[1.5px]',
  lg: 'size-3 border-2',
  xl: 'size-3.5 border-2',
};

export interface UserAvatarProps {
  name: string;
  seed?: string | undefined;
  userId?: string | null | undefined;
  orgSlug?: string | null | undefined;
  avatarFileId?: string | null | undefined;
  avatarUrl?: string | null | undefined;
  avatarDataUrl?: string | null | undefined;
  size?: UserAvatarSize | undefined;
  rounded?: UserAvatarRounded | undefined;
  isAi?: boolean | undefined;
  coworkerKey?: MessengerCoworkerKey | undefined;
  isSystem?: boolean | undefined;
  isApp?: boolean | undefined;
  online?: boolean | null | undefined;
  className?: string | undefined;
}

export function UserAvatar({
  name,
  seed,
  userId,
  orgSlug,
  avatarFileId,
  avatarUrl,
  avatarDataUrl,
  size = 'md',
  rounded,
  isAi = false,
  coworkerKey = 'gm',
  isSystem = false,
  isApp = false,
  online = null,
  className,
}: UserAvatarProps) {
  const safeSrc = sanitizeAvatarSrc(avatarDataUrl) ?? sanitizeAvatarSrc(avatarUrl);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [safeSrc]);

  const resolvedRounded = rounded ?? (size === 'xl' ? '2xl' : size === 'lg' ? 'xl' : 'lg');
  const showImage = safeSrc !== null && !imgFailed;
  const useMemberBlob =
    !isAi && !isSystem && !isApp && !showImage && Boolean(userId && orgSlug && avatarFileId);

  if (useMemberBlob) {
    const memberAvatar = (
      <MemberBlobAvatar
        userId={userId}
        orgSlug={orgSlug}
        avatarFileId={avatarFileId}
        name={name}
        className={cn(
          SIZE_CLASSES[size],
          ROUNDED_CLASSES[resolvedRounded],
          typeof online === 'boolean' ? undefined : className,
        )}
      />
    );
    if (typeof online !== 'boolean') {
      return memberAvatar;
    }
    return (
      <span className={cn('relative inline-flex shrink-0', SIZE_CLASSES[size], className)}>
        {memberAvatar}
        <span
          aria-hidden="true"
          className={cn(
            'absolute -right-0.5 -bottom-0.5 rounded-full border-background',
            online ? 'bg-success' : 'bg-muted-foreground/50',
            DOT_CLASSES[size],
          )}
        />
      </span>
    );
  }

  const toneClass =
    AVATAR_TONES[hashSeed((seed || name || 'ludy').toLowerCase()) % AVATAR_TONES.length]!;

  const fallbackClass = isAi
    ? cn('border', coworkerAvatarTone(coworkerKey))
    : isSystem
      ? 'border border-border bg-muted text-muted-foreground'
      : isApp
        ? 'border border-primary/30 bg-primary/10 text-primary'
        : toneClass;

  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden font-semibold select-none',
        SIZE_CLASSES[size],
        ROUNDED_CLASSES[resolvedRounded],
        !showImage && fallbackClass,
        className,
      )}
      data-slot="user-avatar"
    >
      {showImage ? (
        <img
          src={safeSrc}
          alt=""
          onError={() => setImgFailed(true)}
          className="size-full object-cover"
        />
      ) : isAi ? (
        coworkerKey === 'gm' ? (
          <ProjectIcon
            name="sparkles"
            className={cn(
              size === 'xl' ? 'size-10' : size === 'lg' ? 'size-6' : size === 'xs' ? 'size-3' : 'size-4',
            )}
          />
        ) : (
          coworkerInitial(name, coworkerKey)
        )
      ) : isSystem ? (
        <ProjectIcon
          name="bot"
          className={cn(size === 'xl' ? 'size-9' : size === 'lg' ? 'size-5' : 'size-4')}
        />
      ) : isApp ? (
        <NavIcon
          name="aiConnections"
          className={cn(size === 'xl' ? 'size-9' : size === 'lg' ? 'size-5' : 'size-4')}
        />
      ) : (
        humanInitials(name)
      )}

      {typeof online === 'boolean' ? (
        <span
          className={cn(
            'absolute -right-0.5 -bottom-0.5 rounded-full border-background',
            online ? 'bg-success' : 'bg-muted-foreground/50',
            DOT_CLASSES[size],
          )}
        />
      ) : null}
    </span>
  );
}
