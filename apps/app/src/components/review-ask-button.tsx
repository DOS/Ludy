// SPDX-License-Identifier: AGPL-3.0-only
// Shared AI-off "Mời đánh giá" handoff action for order and booking screens (#8180):
// - Auto-selects when the org has exactly one active Google Business Profile location.
// - Lets the sender choose the right branch by displayName when the org has multiple locations.
// - Keeps the user on the current screen with an accessible error if sessionStorage refuses putReplyHandoff.
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { ReviewLinkItem } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { putReplyHandoff } from '../lib/reply-handoff.ts';

export function ReviewAskButton({
  slug,
  conversationId,
  reviewLinks,
  draftForUrl,
  label,
  ariaLabel,
  locationLabel,
  handoffError,
  testId,
}: {
  slug: string;
  conversationId: string;
  reviewLinks: readonly ReviewLinkItem[];
  draftForUrl: (url: string) => string;
  label: string;
  ariaLabel: string;
  locationLabel: string;
  handoffError: string;
  testId: string;
}) {
  const navigate = useNavigate();
  const [picking, setPicking] = useState(false);
  const [handoffFailed, setHandoffFailed] = useState(false);

  if (reviewLinks.length === 0) return null;

  const handoff = (reviewUrl: string) => {
    if (!putReplyHandoff(conversationId, draftForUrl(reviewUrl))) {
      setHandoffFailed(true);
      return;
    }
    setHandoffFailed(false);
    setPicking(false);
    void navigate({ to: '/o/$slug/social/inbox', params: { slug }, search: { c: conversationId } });
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        aria-label={ariaLabel}
        aria-expanded={reviewLinks.length > 1 ? picking : undefined}
        onClick={() => {
          setHandoffFailed(false);
          if (reviewLinks.length === 1 && reviewLinks[0]) {
            handoff(reviewLinks[0].reviewUrl);
          } else {
            setPicking((v) => !v);
          }
        }}
        data-testid={testId}
      >
        {label}
      </Button>
      {reviewLinks.length > 1 && picking && (
        <NativeSelect
          aria-label={locationLabel}
          className="h-8 max-w-52 max-md:min-h-11"
          defaultValue=""
          onChange={(e) => {
            const chosen = reviewLinks.find((loc) => loc.connectionId === e.target.value);
            if (chosen) handoff(chosen.reviewUrl);
          }}
          data-testid={`${testId}-location`}
        >
          <NativeSelectOption value="" disabled>
            {locationLabel}
          </NativeSelectOption>
          {reviewLinks.map((loc) => (
            <NativeSelectOption key={loc.connectionId} value={loc.connectionId}>
              {loc.displayName}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
      {handoffFailed && (
        <div className="w-full" data-testid={`${testId}-handoff-error`}>
          <ErrorText>{handoffError}</ErrorText>
        </div>
      )}
    </div>
  );
}
