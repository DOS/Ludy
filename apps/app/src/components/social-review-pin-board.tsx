// SPDX-License-Identifier: AGPL-3.0-only
// Public client review pin board (#9796): rendered on /-/review#<token> (single post or plan post) so external
// reviewers can drop a pin on an image coordinate or a video timestamp without a Ludy account, view numbered open
// pin badges and jump between pins and feedback items. Fully keyboard-accessible (image Enter + arrow keys + numeric
// X/Y and video timestamp inputs + numbered pin button list), zero native-title, semantic color tokens only.
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import { scrollBehavior } from '../lib/media.ts';
import { clampSpot, clockOf, isPinnable, nudgePin } from './social-comment-pins.tsx';
import { useImageUrl } from './social-media.tsx';
import { Spinner } from './ui.tsx';

export interface PublicMediaItem {
  id: string;
  type: string;
}

export type PublicDraftPin =
  | { mediaId: string; x: number; y: number }
  | { mediaId: string; timestampMs: number };

export interface PublicFeedbackPin {
  fileId: string;
  x: number | null;
  y: number | null;
  timestampMs: number | null;
}

export interface PublicPinFeedback {
  id?: string;
  name: string;
  body: string | null;
  at: string;
  pin?: PublicFeedbackPin | null;
  resolvedAt?: string | null;
}

export interface PublicBoardPin {
  key: string;
  n: number;
  name: string;
  body: string;
  pin: PublicFeedbackPin;
}

export const publicFeedbackAnchor = (prefix: string, key: string) => `review-fb-${prefix}-${key}`;
export const publicMarkerAnchor = (prefix: string, key: string) => `review-pin-${prefix}-${key}`;

function focusElement(id: string) {
  const el = typeof document === 'undefined' ? null : document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
  el.focus({ preventScroll: true });
}

export const revealPublicFeedback = (prefix: string, key: string) => focusElement(publicFeedbackAnchor(prefix, key));

export function seekPublicVideo(prefix: string, fileId: string, timestampMs: number) {
  if (typeof document === 'undefined') return;
  const videos = document.querySelectorAll<HTMLVideoElement>('video[data-public-pin-file]');
  for (const video of videos) {
    if (video.dataset.publicPinFile === `${prefix}:${fileId}`) {
      video.currentTime = timestampMs / 1000;
    }
  }
}

export function revealPublicPinMarker(prefix: string, key: string, fileId: string, timestampMs: number | null) {
  if (timestampMs !== null) seekPublicVideo(prefix, fileId, timestampMs);
  focusElement(publicMarkerAnchor(prefix, key));
}

// Unique pinnable media items across channels, preserving display order.
export function uniquePublicMedia(channels: readonly (readonly PublicMediaItem[])[]): PublicMediaItem[] {
  const seen = new Set<string>();
  const out: PublicMediaItem[] = [];
  for (const list of channels) {
    for (const item of list) {
      if (!isPinnable(item.type) || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

// Open (unresolved) pinned client feedback items on media shown in this post, numbered oldest first.
export function publicBoardPins(feedback: readonly PublicPinFeedback[], shown: ReadonlySet<string>): PublicBoardPin[] {
  return feedback
    .map((fb, idx) => ({ fb, key: fb.id ?? String(idx) }))
    .filter((entry): entry is { fb: PublicPinFeedback & { pin: PublicFeedbackPin }; key: string } =>
      (entry.fb.resolvedAt ?? null) === null && !!entry.fb.pin && shown.has(entry.fb.pin.fileId),
    )
    .sort((a, b) => a.fb.at.localeCompare(b.fb.at) || a.key.localeCompare(b.key))
    .map((entry, idx) => ({
      key: entry.key,
      n: idx + 1,
      name: entry.fb.name,
      body: entry.fb.body ?? '',
      pin: entry.fb.pin,
    }));
}

const shortExcerpt = (text: string) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
};

function PublicMarker({
  prefix,
  pin,
  label,
  onClick,
  style,
  className,
}: {
  prefix: string;
  pin: PublicBoardPin | null;
  label: string;
  onClick?: () => void;
  style?: React.CSSProperties;
  className?: string;
}) {
  return (
    <button
      type="button"
      id={pin ? publicMarkerAnchor(prefix, pin.key) : undefined}
      aria-label={label}
      onClick={onClick}
      style={style}
      tabIndex={pin ? undefined : -1}
      data-testid={pin ? 'public-pin-marker' : 'public-pin-draft'}
      className={cn(
        "absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-background text-xs font-semibold ring-offset-2 ring-offset-background focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:after:absolute max-md:after:-inset-2.5 max-md:after:content-['']",
        pin ? 'bg-primary text-primary-foreground' : 'bg-warning text-foreground',
        className,
      )}
    >
      {pin ? pin.n : '+'}
    </button>
  );
}

function PublicImagePinCard({
  prefix,
  item,
  label,
  pins,
  draft,
  onDraft,
  canPin,
}: {
  prefix: string;
  item: PublicMediaItem;
  label: string;
  pins: readonly PublicBoardPin[];
  draft: PublicDraftPin | null;
  onDraft: (pin: PublicDraftPin) => void;
  canPin: boolean;
}) {
  const t = useTranslations('social.clientReview');
  const url = useImageUrl(item.id);
  const mine = draft && draft.mediaId === item.id && 'x' in draft ? draft : null;
  const xInputId = `public-pin-x-${prefix}-${item.id}`;
  const yInputId = `public-pin-y-${prefix}-${item.id}`;
  const image = url.url ? (
    <img src={url.url} alt={label} className="block h-auto w-full" draggable={false} />
  ) : (
    <div className="flex aspect-[4/3] items-center justify-center">{url.isLoading ? <Spinner /> : null}</div>
  );
  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-lg border bg-muted">
        {canPin ? (
          <button
            type="button"
            className="block w-full cursor-crosshair ring-offset-2 ring-offset-background focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            aria-label={t('pinImage', { media: label })}
            disabled={!url.url}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const keyboard = e.detail === 0 || rect.width === 0 || rect.height === 0;
              onDraft({
                mediaId: item.id,
                x: keyboard ? 0.5 : clampSpot((e.clientX - rect.left) / rect.width),
                y: keyboard ? 0.5 : clampSpot((e.clientY - rect.top) / rect.height),
              });
            }}
            onKeyDown={(e) => {
              const moved = mine ? nudgePin(mine, e) : null;
              if (!mine || !moved) return;
              e.preventDefault();
              onDraft({ mediaId: item.id, ...moved });
            }}
          >
            {image}
          </button>
        ) : (
          image
        )}
        {canPin && (
          <span className="sr-only" aria-live="polite" data-testid="public-pin-draft-at">
            {mine ? t('pinDraftAt', { x: Math.round(mine.x * 100), y: Math.round(mine.y * 100) }) : ''}
          </span>
        )}
        {pins.map((p) => (
          <PublicMarker
            key={p.key}
            prefix={prefix}
            pin={p}
            label={t('pinMarker', { n: String(p.n), name: p.name, text: shortExcerpt(p.body) })}
            onClick={() => revealPublicFeedback(prefix, p.key)}
            style={{ left: `${(p.pin.x ?? 0) * 100}%`, top: `${(p.pin.y ?? 0) * 100}%` }}
          />
        ))}
        {mine && (
          <PublicMarker
            prefix={prefix}
            pin={null}
            label={t('pinDraftMarker')}
            className="pointer-events-none"
            style={{ left: `${mine.x * 100}%`, top: `${mine.y * 100}%` }}
          />
        )}
      </div>
      {canPin && (
        <div className="flex flex-wrap items-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => onDraft({ mediaId: item.id, x: mine?.x ?? 0.5, y: mine?.y ?? 0.5 })}
          >
            {mine ? t('pinImageSelected', { x: Math.round(mine.x * 100), y: Math.round(mine.y * 100) }) : t('pinImageButton')}
          </Button>
          {mine && (
            <>
              <div className="w-20 space-y-1">
                <Label htmlFor={xInputId} className="text-xs">
                  {t('pinXLabel')}
                </Label>
                <Input
                  id={xInputId}
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  className="max-md:min-h-11"
                  value={Math.round(mine.x * 100)}
                  onChange={(e) => {
                    if (e.target.value.trim() === '') return;
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) onDraft({ mediaId: item.id, x: clampSpot(num / 100), y: mine.y });
                  }}
                />
              </div>
              <div className="w-20 space-y-1">
                <Label htmlFor={yInputId} className="text-xs">
                  {t('pinYLabel')}
                </Label>
                <Input
                  id={yInputId}
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  className="max-md:min-h-11"
                  value={Math.round(mine.y * 100)}
                  onChange={(e) => {
                    if (e.target.value.trim() === '') return;
                    const num = Number(e.target.value);
                    if (Number.isFinite(num)) onDraft({ mediaId: item.id, x: mine.x, y: clampSpot(num / 100) });
                  }}
                />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PublicVideoPinCard({
  prefix,
  item,
  label,
  pins,
  draft,
  onDraft,
  canPin,
}: {
  prefix: string;
  item: PublicMediaItem;
  label: string;
  pins: readonly PublicBoardPin[];
  draft: PublicDraftPin | null;
  onDraft: (pin: PublicDraftPin) => void;
  canPin: boolean;
}) {
  const t = useTranslations('social.clientReview');
  const url = useImageUrl(item.id);
  const video = useRef<HTMLVideoElement>(null);
  const secondsInput = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(0);
  const [duration, setDuration] = useState(0);
  const [manualSeconds, setManualSeconds] = useState('0');
  const mine = draft && draft.mediaId === item.id && 'timestampMs' in draft ? draft : null;
  const secInputId = `public-pin-sec-${prefix}-${item.id}`;
  const seek = (ms: number) => {
    if (video.current) video.current.currentTime = ms / 1000;
  };
  const at = (ms: number) => (duration > 0 ? `${Math.min(100, (ms / 1000 / duration) * 100)}%` : '0%');
  return (
    <div className="space-y-2">
      <div className="overflow-hidden rounded-lg border bg-muted">
        {url.url ? (
          <video
            ref={video}
            src={url.url}
            data-public-pin-file={`${prefix}:${item.id}`}
            controls
            playsInline
            preload="metadata"
            aria-label={label}
            className="block h-auto w-full"
            onTimeUpdate={(e) => {
              const cur = e.currentTarget.currentTime;
              setNow(cur);
              if (typeof document === 'undefined' || document.activeElement !== secondsInput.current) {
                setManualSeconds(String(Math.max(0, Math.floor(cur))));
              }
            }}
            onLoadedMetadata={(e) => {
              if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration);
            }}
          />
        ) : (
          <div className="flex aspect-video items-center justify-center">{url.isLoading ? <Spinner /> : null}</div>
        )}
      </div>
      {(pins.length > 0 || mine) && duration > 0 && (
        <div className="relative mx-3 h-6" data-testid="public-pin-track">
          <div className="absolute inset-x-0 top-1/2 h-0.5 -translate-y-1/2 rounded bg-border" />
          {pins.map((p) => (
            <PublicMarker
              key={p.key}
              prefix={prefix}
              pin={p}
              label={t('pinMarkerAt', {
                n: String(p.n),
                name: p.name,
                time: clockOf((p.pin.timestampMs ?? 0) / 1000),
                text: shortExcerpt(p.body),
              })}
              onClick={() => {
                seek(p.pin.timestampMs ?? 0);
                revealPublicFeedback(prefix, p.key);
              }}
              style={{ left: at(p.pin.timestampMs ?? 0), top: '50%' }}
            />
          ))}
          {mine && (
            <PublicMarker
              prefix={prefix}
              pin={null}
              label={t('pinDraftMarker')}
              className="pointer-events-none"
              style={{ left: at(mine.timestampMs), top: '50%' }}
            />
          )}
        </div>
      )}
      {canPin && (
        <div className="flex flex-wrap items-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => {
              const cur = video.current?.currentTime ?? now;
              const ms = Math.min(86_400_000, Math.max(0, Math.round(cur * 1000)));
              onDraft({ mediaId: item.id, timestampMs: ms });
            }}
          >
            {t('pinVideoHere', { time: clockOf(now) })}
          </Button>
          <div className="w-28 space-y-1">
            <Label htmlFor={secInputId} className="text-xs">
              {t('pinSecondsLabel')}
            </Label>
            <Input
              ref={secondsInput}
              id={secInputId}
              type="number"
              min={0}
              max={86400}
              step={1}
              className="max-md:min-h-11"
              value={manualSeconds}
              onChange={(e) => {
                setManualSeconds(e.target.value);
                if (e.target.value.trim() === '') return;
                const s = Number(e.target.value);
                if (Number.isFinite(s) && s >= 0 && s <= 86400) {
                  onDraft({ mediaId: item.id, timestampMs: Math.round(s * 1000) });
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function PublicReviewPinBoard({
  prefix,
  media,
  pins,
  draft,
  onDraft,
  canPin,
}: {
  prefix: string;
  media: readonly PublicMediaItem[];
  pins: readonly PublicBoardPin[];
  draft: PublicDraftPin | null;
  onDraft: (pin: PublicDraftPin) => void;
  canPin: boolean;
}) {
  const t = useTranslations('social.clientReview');
  const shown = media.filter((m) => isPinnable(m.type));
  if (shown.length === 0) return null;
  let images = 0;
  let videos = 0;
  const labelled = shown.map((m) => {
    const isVideo = m.type.startsWith('video/');
    const n = String(isVideo ? ++videos : ++images);
    return { item: m, isVideo, label: isVideo ? t('videoN', { n }) : t('imageN', { n }) };
  });
  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-label={t('pinsTitle')}>
      <div>
        <h2 className="text-sm font-medium text-foreground">{t('pinsTitle')}</h2>
        {canPin && <p className="text-xs text-muted-foreground">{t('pinsHint')}</p>}
      </div>
      <ul className="grid gap-4 md:grid-cols-2">
        {labelled.map(({ item, isVideo, label }) => {
          const mine = pins.filter((p) => p.pin.fileId === item.id);
          const Board = isVideo ? PublicVideoPinCard : PublicImagePinCard;
          return (
            <li key={item.id} className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              <Board prefix={prefix} item={item} label={label} pins={mine} draft={draft} onDraft={onDraft} canPin={canPin} />
              {mine.length > 0 && (
                <ol className="flex flex-wrap gap-1" aria-label={t('pinList', { media: label })}>
                  {mine.map((p) => (
                    <li key={p.key}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs max-md:min-h-11"
                        onClick={() => {
                          if (p.pin.timestampMs !== null) seekPublicVideo(prefix, item.id, p.pin.timestampMs);
                          revealPublicFeedback(prefix, p.key);
                        }}
                      >
                        {p.pin.timestampMs !== null
                          ? t('pinnedAt', { n: String(p.n), time: clockOf(p.pin.timestampMs / 1000) })
                          : t('pinned', { n: String(p.n) })}{' '}
                        · {shortExcerpt(p.body)}
                      </Button>
                    </li>
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
