// SPDX-License-Identifier: AGPL-3.0-only
// Concurrency guards for the extension popup: keeps latest-wins async renders,
// defers mount side effects (like recording timers) until after DOM commit, and drops
// stale clipboard-copy completions across notice language toggles or re-renders.

export interface RenderPass {
  isCurrent: () => boolean;
  onMount: Array<() => void>;
}

interface PopupConcurrency {
  runRender: (
    clearActiveTimers: () => void,
    build: (pass: RenderPass) => Promise<(() => void) | null>,
  ) => Promise<boolean>;
  invalidateNoticeOp: () => void;
  runNoticeCopy: (
    writeClipboard: () => Promise<void>,
    onResult: (copied: boolean) => void,
  ) => Promise<boolean>;
}

/** Coordinates popup render passes and notice-copy operations against stale async completions. */
export function createPopupConcurrency(): PopupConcurrency {
  let renderSeq = 0;
  let commitSeq = 0;
  let noticeOpSeq = 0;

  return {
    async runRender(clearActiveTimers, build) {
      const seq = ++renderSeq;
      clearActiveTimers();
      const onMount: Array<() => void> = [];
      const isCurrent = () => seq === renderSeq;
      const commit = await build({ isCurrent, onMount });
      if (!commit || !isCurrent()) return false;
      commitSeq += 1;
      try {
        commit();
        if (!isCurrent()) return false;
        for (const run of onMount) {
          if (!isCurrent()) return false;
          run();
        }
      } catch (err) {
        if (isCurrent()) clearActiveTimers();
        throw err;
      }
      return isCurrent();
    },

    invalidateNoticeOp() {
      noticeOpSeq += 1;
    },

    async runNoticeCopy(writeClipboard, onResult) {
      const seq = renderSeq;
      const committed = commitSeq;
      const op = ++noticeOpSeq;
      let copied = false;
      try {
        await writeClipboard();
        copied = true;
      } catch {
        copied = false;
      }
      if (seq !== renderSeq || committed !== commitSeq || op !== noticeOpSeq) return false;
      onResult(copied);
      return true;
    },
  };
}

export interface ActiveTabPermissionApi {
  contains?: ((query: { permissions: string[] }) => Promise<boolean>) | undefined;
}

export type RemovedPermissionsInput =
  | readonly string[]
  | { permissions?: readonly string[] | undefined }
  | null
  | undefined;

export interface ActiveTabTracker {
  captureBaseline: (permissions: ActiveTabPermissionApi | null | undefined) => Promise<void>;
  onMeetingsEnabled: (granted: boolean) => void;
  onWebClipperToggled: (enable: boolean, granted: boolean) => boolean;
  onPermissionsRemoved: (
    removed: RemovedPermissionsInput,
    permissions: ActiveTabPermissionApi | null | undefined,
  ) => Promise<void>;
  onCaptureSucceeded: () => void;
  isJustGranted: () => boolean;
}

async function safeContainsActiveTab(
  permissions: ActiveTabPermissionApi | null | undefined,
): Promise<boolean> {
  try {
    if (!permissions || typeof permissions.contains !== 'function') return false;
    return (await permissions.contains({ permissions: ['activeTab'] })) === true;
  } catch {
    return false;
  }
}

function mayRemoveActiveTab(removed: unknown): boolean {
  try {
    if (Array.isArray(removed)) return removed.includes('activeTab');
    if (typeof removed === 'object' && removed !== null && 'permissions' in removed) {
      const perms = (removed as { permissions?: unknown }).permissions;
      if (Array.isArray(perms)) return perms.includes('activeTab');
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Tracks whether `activeTab` was already held when this popup opened (and never revoked since) vs.
 * granted or re-granted mid-popup by enabling meetings or Web Clipper before a toolbar click activated it.
 */
export function createActiveTabTracker(): ActiveTabTracker {
  let baselinePromise: Promise<void> | null = null;
  let baselineSeq = 0;
  let activatedForPopup: boolean | null = null;
  let justGranted = false;
  let stateSeq = 0;

  const captureBaseline = async (permissions: ActiveTabPermissionApi | null | undefined): Promise<void> => {
    if (activatedForPopup !== null) return;
    if (!baselinePromise || baselineSeq !== stateSeq) {
      const seq = ++stateSeq;
      baselineSeq = seq;
      const pending = safeContainsActiveTab(permissions)
        .then((held) => {
          if (seq === stateSeq && activatedForPopup === null) {
            activatedForPopup = held;
          }
        })
        .finally(() => {
          if (baselinePromise === pending) baselinePromise = null;
        });
      baselinePromise = pending;
    }
    const activePromise = baselinePromise;
    await activePromise;
  };

  return {
    captureBaseline,

    onMeetingsEnabled(granted) {
      if (!granted) return;
      stateSeq += 1;
      if (activatedForPopup === null) activatedForPopup = false;
      if (!activatedForPopup) justGranted = true;
    },

    onWebClipperToggled(enable, granted) {
      if (!enable || !granted) {
        justGranted = false;
        return false;
      }
      stateSeq += 1;
      if (activatedForPopup === null) activatedForPopup = false;
      justGranted = !activatedForPopup;
      return justGranted;
    },

    async onPermissionsRemoved(removed, permissions) {
      if (!mayRemoveActiveTab(removed)) return;
      const seq = ++stateSeq;
      const stillHeld = await safeContainsActiveTab(permissions);
      if (seq !== stateSeq) return;
      if (!stillHeld) {
        activatedForPopup = false;
        justGranted = false;
      }
    },

    onCaptureSucceeded() {
      stateSeq += 1;
      activatedForPopup = true;
      justGranted = false;
    },

    isJustGranted() {
      return justGranted;
    },
  };
}
