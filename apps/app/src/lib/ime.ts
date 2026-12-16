// SPDX-License-Identifier: AGPL-3.0-only
// IME composition guard (#9199): prevents premature Enter submission while typing Vietnamese (Telex/VNI) or CJK text.
// Checks nativeEvent.isComposing, isComposing, and legacy keyCode === 229 (VK_PROCESSKEY) for Safari WebKit bug 165004.

export interface ImeKeyboardEventLike {
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  nativeEvent?: {
    isComposing?: boolean | undefined;
    keyCode?: number | undefined;
  } | undefined;
}

/** Returns true when a keyboard event belongs to an active or Safari-confirming IME composition. */
export function isImeComposing(event: ImeKeyboardEventLike): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}
