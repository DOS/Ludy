// SPDX-License-Identifier: AGPL-3.0-only
// Official brand SVG icons for social channels and ad platforms using theme-aware --platform-* tokens.
import { useId } from 'react';
import { cn } from '@ludy/ui/lib/utils';

const SURFACE_RING_PLATFORMS: ReadonlySet<string> = new Set([
  'threads',
  'tiktok',
  'tiktok_shop',
  'x',
  'google_business',
  'google',
  'meta',
  'sandbox',
]);

const KNOWN_PLATFORMS: ReadonlySet<string> = new Set([
  'facebook_page',
  'zalo_oa',
  'instagram',
  'threads',
  'whatsapp',
  'telegram',
  'linkedin',
  'linkedin_page',
  'youtube',
  'tiktok',
  'tiktok_shop',
  'x',
  'google_business',
  'pinterest',
  'bluesky',
  'mastodon',
  'wordpress',
  'discord',
  'meta',
  'google',
  'web_chat',
  'sandbox',
]);

function PlatformGlyph({ provider, instagramGradientId }: { provider: string; instagramGradientId: string }) {
  switch (provider) {
    case 'facebook_page':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-facebook" />
          <path
            d="M22.7 39.8V25.9h4.6l.7-5.4h-5.3v-3.5c0-1.6.4-2.6 2.7-2.6h2.8V9.6c-.5-.1-2.1-.2-4.1-.2-4 0-6.8 2.5-6.8 7v4.1h-4.6v5.4h4.6v13.9a20.3 20.3 0 0 0 5.4 0Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'zalo_oa':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-zalo" />
          <path
            d="M20 9.5c-6.2 0-11 4.2-11 9.5 0 2.9 1.5 5.5 3.9 7.2-.3 1.4-1.1 2.9-1.9 3.8 1.9-.1 4.1-.7 5.6-1.6 1.1.3 2.2.4 3.4.4 6.2 0 11-4.2 11-9.8 0-5.3-4.8-9.5-11-9.5Z"
            className="fill-platform-glyph"
          />
          <path
            d="M15.6 15.4h8.8l-8.8 7.8h8.8"
            className="fill-none stroke-platform-zalo"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case 'instagram':
      return (
        <>
          <defs>
            <linearGradient id={instagramGradientId} x1="0%" y1="100%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--platform-instagram-a)" />
              <stop offset="50%" stopColor="var(--platform-instagram-b)" />
              <stop offset="100%" stopColor="var(--platform-instagram-c)" />
            </linearGradient>
          </defs>
          <circle cx="20" cy="20" r="20" fill={`url(#${instagramGradientId})`} />
          <rect
            x="11"
            y="11"
            width="18"
            height="18"
            rx="5.2"
            className="fill-none stroke-platform-glyph"
            strokeWidth="2.1"
          />
          <circle cx="20" cy="20" r="4.3" className="fill-none stroke-platform-glyph" strokeWidth="2.1" />
          <circle cx="25.2" cy="14.8" r="1.25" className="fill-platform-glyph" />
        </>
      );

    case 'threads':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-surface" />
          <g transform="translate(9.2 9.2) scale(0.9)">
            <path
              d="M12.186 24h-.007c-3.581-.024-6.334-1.205-8.184-3.509C2.35 18.44 1.5 15.586 1.472 12.01v-.017c.03-3.579.879-6.43 2.525-8.482C5.845 1.205 8.6.024 12.18 0h.014c2.746.02 5.043.725 6.826 2.098 1.677 1.29 2.858 3.13 3.509 5.467l-2.04.569c-1.104-3.96-3.898-5.984-8.304-6.015-2.91.022-5.11.936-6.54 2.717C4.307 6.504 3.616 8.914 3.589 12c.027 3.086.718 5.496 2.057 7.164 1.43 1.783 3.631 2.698 6.54 2.717 2.623-.02 4.358-.631 5.8-2.045 1.647-1.613 1.618-3.593 1.09-4.798-.31-.71-.873-1.3-1.634-1.75-.192 1.352-.622 2.446-1.284 3.272-.886 1.102-2.14 1.704-3.73 1.79-1.202.065-2.361-.218-3.259-.801-1.063-.689-1.685-1.74-1.752-2.964-.065-1.19.408-2.285 1.33-3.082.88-.76 2.119-1.207 3.583-1.291a13.853 13.853 0 0 1 3.02.142c-.126-.742-.375-1.332-.75-1.757-.513-.586-1.308-.883-2.359-.89h-.029c-.844 0-1.992.232-2.721 1.32l-1.757-1.18c.98-1.454 2.568-2.256 4.478-2.256h.044c3.194.02 5.097 1.975 5.287 5.388.108.046.216.094.321.142 1.49.7 2.58 1.761 3.154 3.07.797 1.82.871 4.79-1.548 7.158-1.85 1.81-4.094 2.628-7.277 2.65Zm1.003-11.69c-.242 0-.487.007-.739.021-1.836.103-2.98.946-2.916 2.143.067 1.256 1.452 1.839 2.784 1.767 1.224-.065 2.818-.543 3.086-3.71a10.5 10.5 0 0 0-2.215-.221Z"
              className="fill-platform-threads"
            />
          </g>
        </>
      );

    case 'whatsapp':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-whatsapp" />
          <g transform="translate(8 8)">
            <path
              d="M12.03 2C6.51 2 2.02 6.48 2.02 12c0 1.76.46 3.48 1.34 5L2 22l5.13-1.34A9.96 9.96 0 0 0 12.03 22c5.52 0 10-4.48 10-10S17.55 2 12.03 2Zm0 18.2a8.2 8.2 0 0 1-4.18-1.14l-.3-.18-3.05.8.81-2.97-.2-.31A8.17 8.17 0 0 1 3.82 12c0-4.52 3.68-8.2 8.21-8.2 4.52 0 8.2 3.68 8.2 8.2s-3.68 8.2-8.2 8.2Zm4.5-6.14c-.25-.12-1.46-.72-1.69-.8-.22-.08-.39-.12-.55.12-.16.25-.64.8-.78.96-.14.16-.29.18-.53.06-.25-.12-1.04-.38-1.98-1.22-.73-.65-1.23-1.46-1.37-1.7-.14-.25-.02-.38.11-.5.11-.11.25-.29.37-.43.12-.14.16-.25.25-.41.08-.16.04-.31-.02-.43-.06-.12-.55-1.33-.76-1.82-.2-.48-.4-.41-.55-.42h-.47c-.16 0-.43.06-.66.31-.23.25-.86.84-.86 2.05s.88 2.38 1 2.54c.12.16 1.74 2.65 4.21 3.72.59.25 1.05.41 1.4.52.59.19 1.13.16 1.55.1.47-.07 1.46-.6 1.67-1.17.2-.58.2-1.07.14-1.17-.06-.1-.22-.16-.47-.29Z"
              className="fill-platform-glyph"
            />
          </g>
        </>
      );

    case 'telegram':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-telegram" />
          <path
            d="M28.8 11.9 9.7 19.3c-1.3.5-1.3 1.3-.2 1.6l4.9 1.5 11.3-7.1c.5-.3 1-.1.6.2l-9.1 8.3-.3 5.1c.5 0 .7-.2 1-.5l2.4-2.3 5 3.7c.9.5 1.6.2 1.8-.9l3.3-15.4c.3-1.3-.5-1.9-1.6-1.6Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'linkedin':
    case 'linkedin_page':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-linkedin" />
          <circle cx="13.4" cy="13.2" r="2.05" className="fill-platform-glyph" />
          <rect x="11.6" y="17" width="3.6" height="11.2" rx="0.4" className="fill-platform-glyph" />
          <path
            d="M17.6 17h3.4v1.5h.1c.5-.9 1.7-1.9 3.4-1.9 3.6 0 4.3 2.4 4.3 5.5v6.1h-3.6v-5.4c0-1.3 0-3-1.8-3s-2.1 1.4-2.1 2.9v5.5h-3.7V17Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'youtube':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-youtube" />
          <path
            d="M16.3 14.3c0-.9.9-1.4 1.7-1l9.8 5.7c.8.4.8 1.6 0 2l-9.8 5.7c-.8.4-1.7-.1-1.7-1V14.3Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'tiktok':
    case 'tiktok_shop': {
      const note =
        'M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.28 0 .54.04.79.1V9.01a6.27 6.27 0 0 0-.79-.05 6.34 6.34 0 0 0-6.34 6.34 6.34 6.34 0 0 0 6.34 6.34 6.34 6.34 0 0 0 6.33-6.34V8.69a8.18 8.18 0 0 0 4.78 1.52V6.76a4.85 4.85 0 0 1-1.01-.07Z';
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-surface" />
          <g transform="translate(8.4 8.5) scale(0.9)">
            <path d={note} className="fill-platform-tiktok-a" />
          </g>
          <g transform="translate(10 9.9) scale(0.9)">
            <path d={note} className="fill-platform-tiktok-b" />
          </g>
          <g transform="translate(9.2 9.2) scale(0.9)">
            <path d={note} className="fill-platform-tiktok" />
          </g>
        </>
      );
    }

    case 'x':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-surface" />
          <g transform="translate(9.6 9.6) scale(0.86)">
            <path
              d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"
              className="fill-platform-x"
            />
          </g>
        </>
      );

    case 'google_business':
    case 'google':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-surface" />
          <g transform="translate(9.2 9.2) scale(0.9)">
            <path
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1Z"
              className="fill-platform-google-a"
            />
            <path
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z"
              className="fill-platform-google-d"
            />
            <path
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18A10.96 10.96 0 0 0 1 12c0 1.77.42 3.45 1.18 4.93l2.85-2.22.81-.62Z"
              className="fill-platform-google-c"
            />
            <path
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53Z"
              className="fill-platform-google-b"
            />
          </g>
        </>
      );

    case 'pinterest':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-pinterest" />
          <path
            d="M20.3 10.5c-5.4 0-8.6 3.6-8.6 7.6 0 1.8.9 4.1 2.5 4.9.2.1.4 0 .4-.2l.4-1.6c0-.2 0-.3-.1-.4-.5-.6-.9-1.8-.9-2.8 0-2.8 2.1-5.4 5.8-5.4 3.1 0 5.2 2.1 5.2 5.1 0 3.4-1.7 5.8-3.9 5.8-1.2 0-2.2-1-1.9-2.3.4-1.5 1-3.1 1-4.2 0-1-.5-1.8-1.6-1.8-1.3 0-2.3 1.3-2.3 3.1 0 1.1.4 1.9.4 1.9l-1.5 6.4c-.4 1.6-.1 3.7 0 3.9 0 .1.2.2.3.1.1-.2 1.7-2.2 2.2-4.2l.8-3.1c.4.8 1.6 1.5 2.9 1.5 3.8 0 6.6-3.5 6.6-7.8 0-4.2-3.4-7.5-7.7-7.5Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'bluesky':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-bluesky" />
          <g transform="translate(9 9.5) scale(0.92)">
            <path
              d="M5.2 3.4C7.9 5.5 10.9 9.7 12 12c1.1-2.3 4.1-6.5 6.8-8.6 2-1.5 5.2-2.7 5.2 1 0 .7-.4 6.1-.7 7-.8 3-3.9 3.8-6.6 3.3 4.7.8 5.9 3.5 3.3 6.2-4.9 5-7-1.3-7.6-2.9-.1-.3-.2-.5-.4-.5s-.3.2-.4.5c-.6 1.6-2.7 7.9-7.6 2.9-2.6-2.7-1.4-5.4 3.3-6.2-2.7.5-5.8-.3-6.6-3.3-.3-.9-.7-6.3-.7-7 0-3.7 3.2-2.5 5.2-1Z"
              className="fill-platform-glyph"
            />
          </g>
        </>
      );

    case 'mastodon':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-mastodon" />
          <g transform="translate(9 9) scale(0.92)">
            <path
              d="M21.3 14.1c-.3 1.6-2.9 3.4-5.8 3.7-1.5.2-3 .4-4.6.3-2.6-.1-4.6-.6-4.6-.6 0 .3 0 .5.1.8.3 2.5 2.5 2.7 4.5 2.8 2 .1 3.9-.5 3.9-.5l.1 1.8s-1.4.8-4 .9c-1.4.1-3.2 0-5.2-.6C1.4 21.5.6 16.9.5 12.2c0-1.4 0-2.7 0-3.8C.5 3.5 3.7 2 3.7 2 5.4 1.2 8.2.9 11.2.9h.1c3 0 5.8.3 7.5 1.1 0 0 3.2 1.5 3.2 6.4 0 0 0 3.7-.7 5.7Zm-3.7-5.9v5.4h-2.1V8.4c0-1.1-.5-1.7-1.4-1.7-1 0-1.6.7-1.6 2v2.9h-2.1V8.7c0-1.3-.5-2-1.6-2-.9 0-1.4.6-1.4 1.7v5.2H5.4V8.2c0-1.1.3-2 .9-2.7.6-.7 1.4-1 2.4-1 1.1 0 2 .4 2.6 1.3l.6.9.6-.9c.6-.9 1.4-1.3 2.6-1.3 1 0 1.8.3 2.4 1 .6.7.9 1.6.9 2.7Z"
              className="fill-platform-glyph"
            />
          </g>
        </>
      );

    case 'wordpress':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-wordpress" />
          <circle cx="20" cy="20" r="11.5" className="fill-none stroke-platform-glyph" strokeWidth="1.7" />
          <path
            d="M12.3 14.8h2.6l2.4 7.7 2.2-6.2-.5-1.5h2.5l2.3 7.7 1.9-5.9c.3-.9.2-1.8-.3-2.4.9.9 1.4 2.1 1.1 3.6l-2.6 8.3h-1.8l-2.1-6.9-2.2 6.9h-1.8l-3.7-11.3Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'discord':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-discord" />
          <g transform="translate(8.5 9) scale(0.96)">
            <path
              d="M19.9 4.9A18.5 18.5 0 0 0 15.3 3.5c-.2.4-.4.8-.6 1.2a17.2 17.2 0 0 0-5.4 0c-.2-.4-.4-.8-.6-1.2a18.5 18.5 0 0 0-4.6 1.4C1.2 9.3.4 13.6.8 17.8a18.7 18.7 0 0 0 5.6 2.8c.5-.6.9-1.3 1.2-2-.7-.3-1.3-.6-1.9-1 .2-.1.3-.3.5-.4 3.7 1.7 7.7 1.7 11.4 0 .2.1.3.3.5.4-.6.4-1.2.7-1.9 1 .3.7.7 1.4 1.2 2a18.7 18.7 0 0 0 5.6-2.8c.5-4.9-.8-9.1-3.1-12.9ZM8.2 15.2c-1.1 0-2-1-2-2.2s.9-2.3 2-2.3 2 1 2 2.3-.9 2.2-2 2.2Zm7.6 0c-1.1 0-2-1-2-2.2s.9-2.3 2-2.3 2 1 2 2.3-.9 2.2-2 2.2Z"
              className="fill-platform-glyph"
            />
          </g>
        </>
      );

    case 'meta':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-platform-surface" />
          <path
            d="M11.6 25.2c-2.5 0-4-1.9-4-4.7 0-3.6 2.2-7.3 4.8-7.3 2.2 0 3.8 2 5.9 5.3l1.7 2.8c1.7 2.7 3.1 3.9 5.1 3.9 2.4 0 4-1.9 4-4.7 0-3.6-2.1-7.3-4.7-7.3-2 0-3.4 1.5-5.1 4.2l-1.7 2.7c-1.8 2.9-3.5 5.1-6 5.1Z"
            className="fill-none stroke-platform-meta"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );

    case 'web_chat':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-primary" />
          <path
            d="M20 10.5c-5.8 0-10.5 3.9-10.5 8.8 0 2.5 1.3 4.8 3.4 6.4l-.8 3.8 4-1.9c1.2.4 2.5.5 3.9.5 5.8 0 10.5-3.9 10.5-8.8s-4.7-8.8-10.5-8.8Z"
            className="fill-platform-glyph"
          />
        </>
      );

    case 'sandbox':
      return (
        <>
          <circle cx="20" cy="20" r="20" className="fill-muted" />
          <path
            d="M17 12h6m-5 0v4.4l-4.2 6.7a1.8 1.8 0 0 0 1.5 2.7h9.4a1.8 1.8 0 0 0 1.5-2.7L22 16.4V12"
            className="fill-none stroke-current"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M15.6 21.5h8.8" className="fill-none stroke-current" strokeWidth="1.6" strokeLinecap="round" />
        </>
      );

    default:
      return null;
  }
}

export function PlatformBrandIcon({
  provider,
  size = 'md',
  className,
}: {
  provider: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const instagramGradientId = useId();
  const isKnown = KNOWN_PLATFORMS.has(provider);
  const sizeClass = size === 'sm' ? 'size-8' : 'size-10';

  if (!isKnown) {
    return (
      <span
        aria-hidden="true"
        data-platform={provider}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold tracking-tight text-foreground',
          sizeClass,
          size === 'sm' ? 'text-xs' : 'text-sm',
          className,
        )}
      >
        {provider.slice(0, 2).toUpperCase()}
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      data-platform={provider}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full',
        sizeClass,
        provider === 'sandbox' && 'text-muted-foreground',
        SURFACE_RING_PLATFORMS.has(provider) && 'ring-1 ring-inset ring-border',
        className,
      )}
    >
      <svg viewBox="0 0 40 40" className="size-full" aria-hidden="true">
        <PlatformGlyph provider={provider} instagramGradientId={instagramGradientId} />
      </svg>
    </span>
  );
}
