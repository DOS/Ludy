// SPDX-License-Identifier: AGPL-3.0-only
// Landing page visual guardrails (DESIGN.md 3.5, 3.7, 10; #4518, #5807): no colored rounded icon tiles above headings
// in AppCards, Hero renders OrgChart (not AppShell), and OrgChart avoids shadow-2xl.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const LANDING = join(import.meta.dirname, '..', 'src', 'components', 'landing');
const PUBLIC_MEDIA = join(import.meta.dirname, '..', 'public', 'media');

const EXPECTED_MEDIA_FILES = [
  'ludy-hero-loop-vi.av1.webm',
  'ludy-hero-loop-vi.vp9.webm',
  'ludy-hero-loop-vi.h264.mp4',
  'ludy-hero-poster-vi.avif',
  'ludy-hero-poster-vi.webp',
  'ludy-hero-loop-en.av1.webm',
  'ludy-hero-loop-en.vp9.webm',
  'ludy-hero-loop-en.h264.mp4',
  'ludy-hero-poster-en.avif',
  'ludy-hero-poster-en.webp',
  'ludy-launch-56s-vi.av1.webm',
  'ludy-launch-56s-vi.h264.mp4',
  'ludy-launch-56s-vi.vtt',
  'ludy-launch-56s-en.vtt',
] as const;

const POSTER_FILES = [
  'ludy-hero-poster-vi.avif',
  'ludy-hero-poster-vi.webp',
  'ludy-hero-poster-en.avif',
  'ludy-hero-poster-en.webp',
] as const;

describe('landing component design rules (DESIGN.md 3.5, 3.7, 10)', () => {
  it('renders inline 20px icons beside headings instead of rounded icon tiles in app-cards', () => {
    for (const file of ['app-cards.tsx']) {
      const source = readFileSync(join(LANDING, file), 'utf8');
      expect(source, file).not.toMatch(/size-(?:11|12)\b[^"]*rounded-xl|rounded-xl[^"]*size-(?:11|12)\b/);
      expect(source, file).not.toContain('size-6');
      expect(source, file).toMatch(/<h3[^>]*>[\s\S]*?<Icon[^>]*className=["{`][^"}]*\bsize-5\b/);
    }
  });

  it('renders OrgChart in hero instead of AppShell and avoids shadow-2xl in org-chart', () => {
    const heroSource = readFileSync(join(LANDING, 'hero.tsx'), 'utf8');
    expect(heroSource).toContain('OrgChart');
    expect(heroSource).not.toContain('AppShell');

    const orgChartSource = readFileSync(join(LANDING, 'org-chart.tsx'), 'utf8');
    expect(orgChartSource).not.toContain('shadow-2xl');
  });

  it('mounts ProductVideoSection directly after Hero and ships all 14 media assets with posters <= 60 KB', () => {
    const landingSource = readFileSync(join(LANDING, 'landing.tsx'), 'utf8');
    expect(landingSource).toMatch(/<Hero\b[^>]*\/>\s*<ProductVideoSection\b[^>]*\/>\s*<AppCards\b[^>]*\/>/);

    for (const file of EXPECTED_MEDIA_FILES) {
      const fullPath = join(PUBLIC_MEDIA, file);
      expect(existsSync(fullPath), `${file} must exist under apps/web/public/media/`).toBe(true);
    }

    for (const poster of POSTER_FILES) {
      const sizeBytes = statSync(join(PUBLIC_MEDIA, poster)).size;
      expect(sizeBytes, `${poster} must be <= 60 KB`).toBeLessThanOrEqual(60 * 1024);
    }
  });
});
