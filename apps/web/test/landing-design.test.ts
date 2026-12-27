// SPDX-License-Identifier: AGPL-3.0-only
// Landing page visual guardrails (DESIGN.md 3.5, 3.7, 10; #4518, #5807, #13226): no colored rounded icon tiles above
// headings in AppCards, Hero renders OrgChart (not AppShell), OrgChart avoids shadow-2xl, and ProductVideoSection
// renders only the single server-rendered 56s tour video without a 22s/56s mode switcher.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { prerender } from 'react-dom/static';
import { describe, expect, it } from 'vitest';
import { ProductVideoSection } from '../src/components/landing/product-video';
import { en } from '../src/content/en';
import { vi } from '../src/content/vi';

const LANDING = join(import.meta.dirname, '..', 'src', 'components', 'landing');
const PUBLIC_MEDIA = join(import.meta.dirname, '..', 'public', 'media');

const EXPECTED_MEDIA_FILES = [
  'ludy-hero-poster-vi.avif',
  'ludy-hero-poster-vi.webp',
  'ludy-hero-poster-en.avif',
  'ludy-hero-poster-en.webp',
  'ludy-launch-56s-vi.av1.webm',
  'ludy-launch-56s-vi.h264.mp4',
  'ludy-launch-56s-vi.vtt',
  'ludy-launch-56s-en.vtt',
] as const;

const REMOVED_LOOP_FILES = [
  'ludy-hero-loop-vi.av1.webm',
  'ludy-hero-loop-vi.vp9.webm',
  'ludy-hero-loop-vi.h264.mp4',
  'ludy-hero-loop-en.av1.webm',
  'ludy-hero-loop-en.vp9.webm',
  'ludy-hero-loop-en.h264.mp4',
] as const;

const POSTER_FILES = [
  'ludy-hero-poster-vi.avif',
  'ludy-hero-poster-vi.webp',
  'ludy-hero-poster-en.avif',
  'ludy-hero-poster-en.webp',
] as const;

async function renderVideoHtml(dict: typeof vi): Promise<string> {
  const { prelude } = await prerender(createElement(ProductVideoSection, { dict }));
  return new Response(prelude).text();
}

describe('landing component design rules (DESIGN.md 3.5, 3.7, 10)', () => {
  it('renders inline 20px icons beside headings instead of rounded icon tiles in app-cards', () => {
    for (const file of ['app-cards.tsx']) {
      const source = readFileSync(join(LANDING, file), 'utf8');
      expect(source, file).not.toMatch(/size-(?:11|12)\b[^"]*rounded-xl|rounded-xl[^"]*size-(?:11|12)\b/);
      expect(source, file).not.toContain('size-6');
      expect(source, file).toContain('<Logo className="size-7" />');
    }
  });

  it('renders OrgChart in hero instead of AppShell and avoids shadow-2xl in org-chart', () => {
    const heroSource = readFileSync(join(LANDING, 'hero.tsx'), 'utf8');
    expect(heroSource).toContain('OrgChart');
    expect(heroSource).not.toContain('AppShell');

    const orgChartSource = readFileSync(join(LANDING, 'org-chart.tsx'), 'utf8');
    expect(orgChartSource).not.toContain('shadow-2xl');
  });

  it('mounts ProductVideoSection directly after Hero as a single 56s server-rendered video with 8 media assets and posters <= 60 KB', async () => {
    const landingSource = readFileSync(join(LANDING, 'landing.tsx'), 'utf8');
    expect(landingSource).toMatch(/<Hero\b[^>]*\/>\s*<ProductVideoSection\b[^>]*\/>\s*<AppCards\b[^>]*\/>/);

    const videoSource = readFileSync(join(LANDING, 'product-video.tsx'), 'utf8');
    expect(videoSource).not.toContain("'use client'");
    expect(videoSource).not.toContain('"use client"');
    expect(videoSource).not.toContain('ludy-hero-loop');
    expect(videoSource).not.toContain('aria-pressed');

    for (const file of EXPECTED_MEDIA_FILES) {
      const fullPath = join(PUBLIC_MEDIA, file);
      expect(existsSync(fullPath), `${file} must exist under apps/web/public/media/`).toBe(true);
    }

    for (const file of REMOVED_LOOP_FILES) {
      const fullPath = join(PUBLIC_MEDIA, file);
      expect(existsSync(fullPath), `${file} must be removed from apps/web/public/media/`).toBe(false);
    }

    for (const poster of POSTER_FILES) {
      const sizeBytes = statSync(join(PUBLIC_MEDIA, poster)).size;
      expect(sizeBytes, `${poster} must be <= 60 KB`).toBeLessThanOrEqual(60 * 1024);
    }

    for (const [lang, dict] of [
      ['vi', vi],
      ['en', en],
    ] as const) {
      const html = await renderVideoHtml(dict);
      expect(html.match(/<video\b/g), `${lang} renders exactly one video`).toHaveLength(1);
      expect(html, `${lang} renders no switcher or control buttons`).not.toContain('<button');
      expect(html, `${lang} uses localized WebP poster`).toContain(`poster="/media/ludy-hero-poster-${lang}.webp"`);
      expect(html, `${lang} sets preload metadata`).toContain('preload="metadata"');
      expect(html, `${lang} includes AV1 WebM source`).toContain('src="/media/ludy-launch-56s-vi.av1.webm"');
      expect(html, `${lang} includes H.264 MP4 source`).toContain('src="/media/ludy-launch-56s-vi.h264.mp4"');
      expect(html, `${lang} includes VI captions`).toContain('src="/media/ludy-launch-56s-vi.vtt"');
      expect(html, `${lang} includes EN captions`).toContain('src="/media/ludy-launch-56s-en.vtt"');
      const otherLang = lang === 'vi' ? 'en' : 'vi';
      const defaultTrack = html.match(new RegExp(`<track\\b[^>]*src="/media/ludy-launch-56s-${lang}\\.vtt"[^>]*>`))?.[0] ?? '';
      const otherTrack = html.match(new RegExp(`<track\\b[^>]*src="/media/ludy-launch-56s-${otherLang}\\.vtt"[^>]*>`))?.[0] ?? '';
      expect(defaultTrack, `${lang} marks its language caption track as default`).toMatch(/\bdefault(?:="")?(?=[\s/>])/);
      expect(otherTrack, `${lang} does not mark ${otherLang} caption track as default`).not.toMatch(/\bdefault(?:="")?(?=[\s/>])/);
      expect(html, `${lang} renders caption note`).toContain(dict.video.fullNote);
    }
  });
});
