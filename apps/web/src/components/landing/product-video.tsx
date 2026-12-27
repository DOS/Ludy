// SPDX-License-Identifier: AGPL-3.0-only
import type { Dictionary } from '../../content/vi';
import { Section, SectionHead } from './ui';

// Product showcase below Hero: single 56s narrated launch tour with localized WebP poster and VI/EN WebVTT captions.
export function ProductVideoSection({ dict }: { dict: Dictionary }) {
  const v = dict.video;
  const lang = dict.lang === 'en' ? 'en' : 'vi';

  return (
    <Section id="video" labelledBy="video-heading" tinted={false}>
      <SectionHead id="video-heading" title={v.heading} lead={v.lead} />

      <div className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="relative aspect-video w-full bg-surface-2">
          <video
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
        </div>

        <p className="border-t border-line bg-surface px-4 py-3 text-xs text-muted">{v.fullNote}</p>
      </div>
    </Section>
  );
}
