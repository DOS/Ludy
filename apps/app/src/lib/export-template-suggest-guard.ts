// SPDX-License-Identifier: AGPL-3.0-only
// Draft-generation token for Ly's async export template suggestion (#8114).
// A suggestion answer may only touch the draft that asked: the drawer bumps the
// generation whenever the active draft changes, is cancelled or closed, and
// applies an answer only while the token it captured at request time is current.
export type SuggestGuard = {
  /** Token for a new request: the generation at the time of asking. */
  capture: () => number;
  /** The active draft changed, was cancelled or the drawer closed: older answers are stale. */
  invalidate: () => void;
  /** Runs `apply` only when `token` is still current; a stale answer is dropped silently. */
  applyIfCurrent: (token: number, apply: () => void) => boolean;
};

export function createSuggestGuard(): SuggestGuard {
  let generation = 0;
  return {
    capture: () => generation,
    invalidate: () => {
      generation += 1;
    },
    applyIfCurrent: (token, apply) => {
      if (token !== generation) return false;
      apply();
      return true;
    },
  };
}
