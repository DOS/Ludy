// SPDX-License-Identifier: AGPL-3.0-only
// Optional, 100% Web2-friendly "Independent Hash Anchor" verification block for SignVerifyProofCard
// (ADR-0069 Phase 1c, Slice 95c, #9181). Completely invisible when no anchor receipt is present.
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  formatAnchorProviderLabel,
  formatAnchorTimestampSafe,
  sanitizeAnchorExplorerUrl,
  shouldDisplayAnchorReceipt,
  truncateAnchorHex,
  type SignHashAnchorReceipt,
} from '../../lib/sign-anchor-display.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';

export interface SignVerifyAnchorBlockProps {
  readonly receipt?: SignHashAnchorReceipt | null | undefined;
  readonly scopeKey?: string | undefined;
  readonly className?: string | undefined;
}

export function SignVerifyAnchorBlock({
  receipt,
  scopeKey = 'default',
  className,
}: SignVerifyAnchorBlockProps) {
  const t = useTranslations('sign.hashAnchor');
  const locale = useLocale();
  const f = useFormat();

  const [copyBusy, setCopyBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const copyBusyRef = useRef(false);
  const scopeKeyRef = useRef(scopeKey);
  const lastAnnouncementRef = useRef('');
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const announce = (message: string) => {
    // Append a no-break space when repeating the exact same message so VoiceOver re-announces it.
    const nextMessage = message === lastAnnouncementRef.current ? `${message}\u00A0` : message;
    lastAnnouncementRef.current = nextMessage;
    setAnnouncement(nextMessage);
  };

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    copyBusyRef.current = false;
    setCopyBusy(false);
    setCopied(false);
    setAnnouncement('');
    lastAnnouncementRef.current = '';
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  if (!shouldDisplayAnchorReceipt(receipt)) {
    return null;
  }

  const normalizedLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const providerLabel = formatAnchorProviderLabel(receipt, normalizedLocale);

  if (receipt.status === 'pending') {
    return (
      <div
        className={cn(
          'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-2.5 text-xs text-muted-foreground',
          className,
        )}
        data-testid="verify-hash-anchor-pending"
      >
        <div className="flex items-center gap-2">
          <span className="size-2 shrink-0 rounded-full bg-primary/70" aria-hidden="true" />
          <span>{t('pendingNotice')}</span>
        </div>
        <Badge variant="outline" className="text-xs" data-testid="verify-anchor-provider-badge">
          {providerLabel}
        </Badge>
      </div>
    );
  }

  const cleanTxId = receipt.txId?.trim() ?? '';
  const cleanBlockRef = receipt.blockRef?.trim() ?? '';
  const cleanMerkleRoot = receipt.merkleRoot?.trim() ?? '';
  const formattedAnchoredAt = formatAnchorTimestampSafe(receipt.anchoredAt, (iso) => f.dateTime(iso));
  const safeExplorerUrl = sanitizeAnchorExplorerUrl(receipt.explorerUrl);

  const handleCopyTxId = async () => {
    if (!cleanTxId || copyBusyRef.current) return;
    const activeScope = scopeKeyRef.current;
    copyBusyRef.current = true;
    setCopyBusy(true);
    try {
      const ok = await copyTextToClipboard(cleanTxId);
      if (scopeKeyRef.current !== activeScope) return;
      if (ok) {
        setCopied(true);
        announce(t('copyTxSuccess'));
        toast(t('copyTxSuccess'), 'success');
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 2500);
      } else {
        setCopied(false);
        announce(t('copyTxFailed'));
        toast(t('copyTxFailed'), 'error');
      }
    } finally {
      if (scopeKeyRef.current === activeScope) {
        copyBusyRef.current = false;
        setCopyBusy(false);
      }
    }
  };

  return (
    <section
      className={cn(
        'space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3.5 text-sm',
        className,
      )}
      data-testid="verify-hash-anchor-block"
    >
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="verify-anchor-live-region"
      >
        {announcement}
      </p>

      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            <Badge variant="success" data-testid="verify-anchor-status-badge">
              {t('statusAnchored')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Badge variant="outline" className="shrink-0" data-testid="verify-anchor-provider-badge">
          {providerLabel}
        </Badge>
      </div>

      <dl className="grid gap-3 rounded-md border border-border/60 bg-card/80 p-3 text-sm sm:grid-cols-2">
        {cleanTxId ? (
          <div className="space-y-1 sm:col-span-2">
            <dt className="text-xs text-muted-foreground">{t('txIdLabel')}</dt>
            <dd className="flex flex-wrap items-center justify-between gap-2">
              <span
                className="font-mono text-xs font-medium text-foreground break-all"
                data-testid="verify-anchor-tx-id"
              >
                {truncateAnchorHex(cleanTxId, 10, 8)}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 shrink-0 print:hidden"
                aria-disabled={copyBusy ? 'true' : undefined}
                aria-label={t('copyTxAriaLabel')}
                onClick={() => void handleCopyTxId()}
                data-testid="verify-anchor-copy-tx-btn"
              >
                {copied ? t('copyTxCopied') : t('copyTxButton')}
              </Button>
            </dd>
          </div>
        ) : null}

        {cleanBlockRef ? (
          <div className="space-y-0.5">
            <dt className="text-xs text-muted-foreground">{t('blockRefLabel')}</dt>
            <dd className="font-mono text-xs text-foreground" data-testid="verify-anchor-block-ref">
              {cleanBlockRef}
            </dd>
          </div>
        ) : null}

        {cleanMerkleRoot ? (
          <div className="space-y-0.5">
            <dt className="text-xs text-muted-foreground">{t('merkleRootLabel')}</dt>
            <dd
              className="font-mono text-xs text-foreground"
              data-testid="verify-anchor-merkle-root"
            >
              {truncateAnchorHex(cleanMerkleRoot, 10, 8)}
            </dd>
          </div>
        ) : null}

        {formattedAnchoredAt ? (
          <div className="space-y-0.5">
            <dt className="text-xs text-muted-foreground">{t('anchoredAtLabel')}</dt>
            <dd className="font-mono text-xs text-foreground" data-testid="verify-anchor-anchored-at">
              {formattedAnchoredAt}
            </dd>
          </div>
        ) : null}
      </dl>

      {safeExplorerUrl ? (
        <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
          <a
            href={safeExplorerUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md px-1 text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            data-testid="verify-anchor-explorer-link"
          >
            <span>{t('explorerLinkLabel')}</span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-3.5 shrink-0"
              aria-hidden="true"
            >
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              <polyline points="15 3 21 3 21 9" />
              <line x1="10" x2="21" y1="14" y2="3" />
            </svg>
          </a>
        </div>
      ) : null}

      <p className="text-xs leading-relaxed text-muted-foreground" data-testid="verify-anchor-legal-note">
        {t('legalNote')}
      </p>
    </section>
  );
}
