// SPDX-License-Identifier: AGPL-3.0-only
// Verifies Vietnamese/CJK IME Enter-submit guard (#9199): covers nativeEvent.isComposing, isComposing, and Safari keyCode 229.
import { describe, expect, it } from 'vitest';
import { isImeComposing } from '../src/lib/ime.ts';

describe('isImeComposing', () => {
  it('returns false for ordinary Enter key events outside IME composition', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isImeComposing({})).toBe(false);
  });

  it('returns true when event.isComposing or event.nativeEvent.isComposing is true', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
  });

  it('returns true when keyCode is 229 (VK_PROCESSKEY / Safari WebKit bug 165004)', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 229, nativeEvent: { isComposing: false } })).toBe(true);
    expect(isImeComposing({ isComposing: false, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });
});
