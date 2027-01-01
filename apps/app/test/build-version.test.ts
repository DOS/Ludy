// SPDX-License-Identifier: AGPL-3.0-only
// BUILD stays exported for SettingsAboutPage; mismatch polling and VersionBanner were removed (#14198).
import { describe, expect, it } from 'vitest';
import { BUILD } from '../src/lib/build-version.ts';

describe('BUILD', () => {
  it('exposes a string build identifier', () => {
    expect(typeof BUILD).toBe('string');
  });
});
