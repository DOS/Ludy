// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  isReservedOrgSlug,
  isValidOrgSlugFormat,
  normalizeOrgSlug,
  RESERVED_ORG_SLUGS,
  zOrgSlug,
} from '../src/org-slug.ts';

describe('org-slug contract (#8759)', () => {
  it('normalizes whitespace and case', () => {
    expect(normalizeOrgSlug('  DOS  ')).toBe('dos');
    expect(normalizeOrgSlug('Cong-Ty-ABC')).toBe('cong-ty-abc');
  });

  it('rejects every reserved top-level prefix case-insensitively', () => {
    expect(RESERVED_ORG_SLUGS.length).toBeGreaterThanOrEqual(50);
    for (const slug of RESERVED_ORG_SLUGS) {
      expect(isReservedOrgSlug(slug), slug).toBe(true);
      expect(isReservedOrgSlug(slug.toUpperCase()), slug).toBe(true);
      expect(zOrgSlug.safeParse(slug).success, slug).toBe(false);
    }
  });

  it('accepts valid 2-48 char slugs with single hyphens', () => {
    for (const valid of ['vn', 'dos', 'cong-ty-tnhh-dos', 'a1-b2-c3', 'a'.repeat(48)]) {
      expect(isReservedOrgSlug(valid), valid).toBe(false);
      expect(isValidOrgSlugFormat(valid), valid).toBe(true);
      expect(zOrgSlug.parse(valid)).toBe(valid);
    }
    expect(zOrgSlug.parse('  DOS  ')).toBe('dos');
  });

  it('rejects invalid formats, consecutive hyphens, and out-of-range lengths', () => {
    for (const bad of ['', 'a', '-ab', 'ab-', 'a--b', 'ab_cd', 'ab.cd', 'a'.repeat(49), 'hello world']) {
      expect(isValidOrgSlugFormat(bad), bad).toBe(false);
      expect(zOrgSlug.safeParse(bad).success, bad).toBe(false);
    }
  });
});
