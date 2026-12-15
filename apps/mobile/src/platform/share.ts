// SPDX-License-Identifier: AGPL-3.0-only
// Native share sheet and clipboard port for sharing published meeting minutes outside Ludy (issue #8980).

export interface SharePort {
  copyText(text: string): Promise<boolean>;
  shareText(input: { title?: string; message: string }): Promise<'shared' | 'dismissed' | 'unavailable'>;
}

export interface SharePortDeps {
  setClipboardString?: (text: string) => void | Promise<void>;
  openShareSheet?: (content: { title?: string; message: string }) => Promise<{ action: string }>;
  dismissedAction?: string;
}

export function createSharePort(deps: SharePortDeps = {}): SharePort {
  const dismissedAction = deps.dismissedAction ?? 'dismissedAction';
  return {
    async copyText(text) {
      if (!text) return false;
      if (deps.setClipboardString) {
        try {
          await deps.setClipboardString(text);
          return true;
        } catch {
          return false;
        }
      }
      const navClipboard = (globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } })
        .navigator?.clipboard;
      if (navClipboard && typeof navClipboard.writeText === 'function') {
        try {
          await navClipboard.writeText(text);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    },

    async shareText(input) {
      if (!input.message || !deps.openShareSheet) return 'unavailable';
      try {
        const result = await deps.openShareSheet({
          message: input.message,
          ...(input.title ? { title: input.title } : {}),
        });
        return result.action === dismissedAction ? 'dismissed' : 'shared';
      } catch {
        return 'unavailable';
      }
    },
  };
}
