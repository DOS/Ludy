// SPDX-License-Identifier: AGPL-3.0-only
// Conditional native Web Share action button for shareable URLs.
// Reuses canNativeShare and shareOrCopy from lib/web-share.ts with double-click, unmount,
// URL-change, and caller staleness guards.
import { useEffect, useRef, useState } from 'react';
import { Button } from '@ludy/ui/components/button';
import { toast } from '../lib/toast.ts';
import { canNativeShare, shareOrCopy, type SharePayloadInput } from '../lib/web-share.ts';

function ShareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.59 13.51 6.83 3.98" />
      <path d="m15.41 6.51-6.82 3.98" />
    </svg>
  );
}

export interface NativeShareButtonProps {
  url: string;
  title?: string | undefined;
  label: string;
  ariaLabel: string;
  sharedToast: string;
  copiedToast: string;
  failedToast: string;
  testId: string;
  size?: 'default' | 'sm' | undefined;
  className?: string | undefined;
  disabled?: boolean | undefined;
  onShared?: (() => void) | undefined;
  onCopied?: (() => void) | undefined;
  onFailed?: (() => void) | undefined;
  createStaleCheck?: (() => () => boolean) | undefined;
}

export function NativeShareButton({
  url,
  title,
  label,
  ariaLabel,
  sharedToast,
  copiedToast,
  failedToast,
  testId,
  size = 'default',
  className,
  disabled = false,
  onShared,
  onCopied,
  onFailed,
  createStaleCheck,
}: NativeShareButtonProps) {
  const [sharing, setSharing] = useState(false);
  const mountedRef = useRef(true);
  const sharingRef = useRef(false);
  const shareSeqRef = useRef(0);

  const trimmedTitle = title?.trim();
  const sharePayload: SharePayloadInput =
    trimmedTitle && trimmedTitle.length > 0 ? { title: trimmedTitle, url } : { url };
  const supported = canNativeShare(sharePayload);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shareSeqRef.current += 1;
      sharingRef.current = false;
    };
  }, []);

  useEffect(() => {
    shareSeqRef.current += 1;
    sharingRef.current = false;
    setSharing(false);
  }, [url]);

  if (!supported) {
    return null;
  }

  const handleShare = async () => {
    if (disabled || sharingRef.current) return;
    const isStale = createStaleCheck?.();
    sharingRef.current = true;
    setSharing(true);
    const seq = ++shareSeqRef.current;
    const checkStale = () => {
      if (!mountedRef.current || shareSeqRef.current !== seq) return true;
      try {
        return Boolean(isStale?.());
      } catch {
        return true;
      }
    };
    try {
      const result = await shareOrCopy(sharePayload, { isStale: checkStale }).catch(() => ({
        ok: false as const,
        outcome: 'failed' as const,
      }));
      if (checkStale()) return;
      if (result.outcome === 'shared') {
        onShared?.();
        toast(sharedToast, 'success');
      } else if (result.outcome === 'copied') {
        onCopied?.();
        toast(copiedToast, 'success');
      } else if (result.outcome === 'failed' || result.outcome === 'invalid') {
        onFailed?.();
        toast(failedToast, 'error');
      }
    } finally {
      if (shareSeqRef.current === seq) {
        sharingRef.current = false;
        if (mountedRef.current) {
          setSharing(false);
        }
      }
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      disabled={disabled}
      aria-busy={sharing}
      aria-label={ariaLabel}
      data-testid={testId}
      className={className ? `min-h-11 shrink-0 gap-1.5 ${className}` : 'min-h-11 shrink-0 gap-1.5'}
      onClick={() => void handleShare()}
    >
      <ShareIcon />
      <span>{label}</span>
    </Button>
  );
}
