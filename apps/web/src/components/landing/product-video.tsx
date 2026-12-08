// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Dictionary } from '../../content/vi';
import { Section, SectionHead } from './ui';

type Mode = 'loop' | 'full';

type NavigatorWithConnection = Navigator & {
  connection?: {
    saveData?: boolean;
  };
};

// Product motion showcase below Hero: lazy-mounted 22s silent loop with AVIF/WebP poster,
// plus on-demand 56s narrated launch tour with VI/EN WebVTT captions.
export function ProductVideoSection({ dict }: { dict: Dictionary }) {
  const v = dict.video;
  const lang = dict.lang === 'en' ? 'en' : 'vi';

  const [mode, setMode] = useState<Mode>('loop');
  const [inView, setInView] = useState(false);
  const [hasEntered, setHasEntered] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [saveData, setSaveData] = useState(false);
  const [userPaused, setUserPaused] = useState(false);
  const [userForcedPlay, setUserForcedPlay] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const loopVideoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncMotion = () => setReducedMotion(mql.matches);
    syncMotion();
    mql.addEventListener('change', syncMotion);

    const nav = navigator as NavigatorWithConnection;
    setSaveData(nav.connection?.saveData === true);

    return () => {
      mql.removeEventListener('change', syncMotion);
    };
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setInView(entry.isIntersecting);
          if (entry.isIntersecting) setHasEntered(true);
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const autoAllowed = !reducedMotion && !saveData;
  const shouldMountLoop = mode === 'loop' && (userForcedPlay || (hasEntered && autoAllowed));
  const shouldPlayLoop = shouldMountLoop && inView && !userPaused;

  useEffect(() => {
    const video = loopVideoRef.current;
    if (!video) return;

    if (shouldPlayLoop) {
      const promise = video.play();
      if (promise) {
        promise.catch(() => {
          setIsPlaying(false);
        });
      }
    } else {
      video.pause();
    }
  }, [shouldMountLoop, shouldPlayLoop]);

  const handleModeChange = (next: Mode) => {
    setMode(next);
    if (next === 'full') {
      setIsPlaying(false);
    }
  };

  const handleTogglePlay = () => {
    if (isPlaying) {
      setUserPaused(true);
      setUserForcedPlay(false);
      loopVideoRef.current?.pause();
    } else {
      setUserPaused(false);
      setUserForcedPlay(true);
      const promise = loopVideoRef.current?.play();
      if (promise) {
        promise.catch(() => {
          setIsPlaying(false);
        });
      }
    }
  };

  const tabBase =
    'inline-flex min-h-11 items-center justify-center rounded-md px-4 text-sm font-medium whitespace-nowrap transition-colors';
  const tabActive = 'bg-accent text-accent-fg';
  const tabInactive = 'border border-line-strong/70 bg-surface text-fg hover:bg-surface-2';

  const caption =
    mode === 'full' ? v.fullNote : reducedMotion && !isPlaying ? v.reducedMotionNote : v.loopNote;

  return (
    <Section id="video" labelledBy="video-heading" tinted={false}>
      <SectionHead id="video-heading" title={v.heading} lead={v.lead} />

      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-col items-start gap-2 border-b border-line bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={mode === 'loop'}
              onClick={() => handleModeChange('loop')}
              className={`${tabBase} ${mode === 'loop' ? tabActive : tabInactive}`}
            >
              {v.loopTab}
            </button>
            <button
              type="button"
              aria-pressed={mode === 'full'}
              onClick={() => handleModeChange('full')}
              className={`${tabBase} ${mode === 'full' ? tabActive : tabInactive}`}
            >
              {v.fullTab}
            </button>
          </div>

          {mode === 'loop' ? (
            <button
              type="button"
              onClick={handleTogglePlay}
              className="inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-line-strong/70 bg-surface px-3.5 text-sm font-medium text-fg whitespace-nowrap transition-colors hover:bg-surface-2"
            >
              {isPlaying ? (
                <Pause className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <Play className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span className="inline-grid text-left">
                <span
                  className={`[grid-area:1/1] ${isPlaying ? '' : 'invisible'}`}
                  aria-hidden={!isPlaying}
                >
                  {v.pauseLabel}
                </span>
                <span
                  className={`[grid-area:1/1] ${isPlaying ? 'invisible' : ''}`}
                  aria-hidden={isPlaying}
                >
                  {v.playLabel}
                </span>
              </span>
            </button>
          ) : null}
        </div>

        <div ref={stageRef} className="relative aspect-video w-full bg-surface-2">
          {mode === 'loop' ? (
            <>
              <picture>
                <source type="image/avif" srcSet={`/media/ludy-hero-poster-${lang}.avif`} />
                <img
                  src={`/media/ludy-hero-poster-${lang}.webp`}
                  alt={v.posterAlt}
                  width={1280}
                  height={720}
                  loading="lazy"
                  decoding="async"
                  className="block h-full w-full object-cover"
                />
              </picture>

              {shouldMountLoop ? (
                <video
                  ref={loopVideoRef}
                  autoPlay
                  muted
                  loop
                  playsInline
                  aria-label={v.loopAriaLabel}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  className="absolute inset-0 h-full w-full object-cover"
                >
                  <source
                    src={`/media/ludy-hero-loop-${lang}.av1.webm`}
                    type="video/webm; codecs=av01.0.05M.08"
                  />
                  <source
                    src={`/media/ludy-hero-loop-${lang}.vp9.webm`}
                    type="video/webm; codecs=vp9"
                  />
                  <source src={`/media/ludy-hero-loop-${lang}.h264.mp4`} type="video/mp4" />
                </video>
              ) : null}
            </>
          ) : (
            <video
              key="full-launch"
              controls
              playsInline
              preload="metadata"
              poster={`/media/ludy-hero-poster-${lang}.webp`}
              aria-label={v.fullAriaLabel}
              className="block h-full w-full bg-surface-2 object-contain"
            >
              <source
                src="/media/ludy-launch-56s-vi.av1.webm"
                type="video/webm; codecs=av01.0.05M.08,opus"
              />
              <source src="/media/ludy-launch-56s-vi.h264.mp4" type="video/mp4" />
              <track
                kind="captions"
                src="/media/ludy-launch-56s-vi.vtt"
                srcLang="vi"
                label={v.trackViLabel}
                default={lang === 'vi'}
              />
              <track
                kind="captions"
                src="/media/ludy-launch-56s-en.vtt"
                srcLang="en"
                label={v.trackEnLabel}
                default={lang === 'en'}
              />
            </video>
          )}
        </div>

        <p className="border-t border-line bg-surface px-4 py-3 text-xs text-muted">{caption}</p>
      </div>
    </Section>
  );
}
