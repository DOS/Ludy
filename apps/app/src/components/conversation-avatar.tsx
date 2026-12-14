// SPDX-License-Identifier: AGPL-3.0-only
// Circular customer initials avatar with optional corner channel brand badge (Intercom/Crisp Inbox pattern, #8796).
// Uses semantic @ludy/ui theme tokens only (no raw palette colors) and marks decorative visuals aria-hidden.
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { PlatformBrandIcon } from './platform-brand-icon.tsx';

const AVATAR_TONES = [
  'bg-label-purple/12 text-label-purple ring-1 ring-inset ring-label-purple/20',
  'bg-label-blue/12 text-label-blue ring-1 ring-inset ring-label-blue/20',
  'bg-label-teal/12 text-label-teal ring-1 ring-inset ring-label-teal/20',
  'bg-label-green/12 text-label-green ring-1 ring-inset ring-label-green/20',
  'bg-label-orange/12 text-label-orange ring-1 ring-inset ring-label-orange/20',
  'bg-label-pink/12 text-label-pink ring-1 ring-inset ring-label-pink/20',
] as const;

export function customerInitials(name: string): string {
  const cleaned = name.replace(/^[@#.\s]+/u, '').trim();
  if (!cleaned) return '?';
  const parts = cleaned.split(/\s+/u).filter(Boolean);
  if (parts.length === 1) {
    const chars = Array.from(parts[0]!);
    return chars.slice(0, 2).join('').toUpperCase();
  }
  const first = Array.from(parts[0]!)[0] ?? '';
  const last = Array.from(parts[parts.length - 1]!)[0] ?? '';
  return `${first}${last}`.toUpperCase() || '?';
}

function toneForName(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}

export function ChannelCornerBadge({
  provider,
  className,
}: {
  provider: string;
  className?: string;
}) {
  if (provider === 'email') {
    return (
      <span
        aria-hidden="true"
        data-platform="email"
        className={cn(
          'inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-card text-muted-foreground ring-1 ring-border',
          className,
        )}
      >
        <NavIcon name="email" className="size-2.5" />
      </span>
    );
  }
  return (
    <PlatformBrandIcon
      provider={provider}
      size="sm"
      className={cn('size-4', className)}
    />
  );
}

export function ConversationAvatar({
  name,
  provider,
  size = 'md',
  showChannelBadge = true,
  className,
}: {
  name: string;
  provider?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showChannelBadge?: boolean;
  className?: string;
}) {
  const sizeClass =
    size === 'xs'
      ? 'size-6 text-xs'
      : size === 'sm'
        ? 'size-8 text-xs'
        : size === 'lg'
          ? 'size-10 text-sm'
          : 'size-9 text-xs';
  const badgeClass =
    size === 'lg'
      ? 'size-4.5 ring-2 ring-card'
      : 'size-4 ring-2 ring-card';

  return (
    <span
      aria-hidden="true"
      className={cn('relative inline-flex shrink-0 select-none', className)}
    >
      <span
        className={cn(
          'inline-flex items-center justify-center rounded-full font-semibold tracking-tight',
          sizeClass,
          toneForName(name),
        )}
      >
        {customerInitials(name)}
      </span>
      {showChannelBadge && provider && (
        <span className="absolute -right-0.5 -bottom-0.5 flex">
          <ChannelCornerBadge provider={provider} className={badgeClass} />
        </span>
      )}
    </span>
  );
}
