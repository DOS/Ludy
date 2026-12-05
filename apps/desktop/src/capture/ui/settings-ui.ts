// SPDX-License-Identifier: AGPL-3.0-only
// Desktop Settings window DOM controller (ludy-desktop://ui/settings.html).

export interface SettingsViewState {
  orgSlug: string | null;
  serverHost?: string | null;
  notificationsAvailable: boolean;
  notesAvailable: boolean;
  reconnectNeeded: boolean;
  notificationsEnabled: boolean;
  quickAddEnabled: boolean;
  quickAddAccelerator: string;
  defaultAccelerator: string;
  platform: string;
  shortcutError: string | null;
}

interface SettingsBridge {
  settingsInit(): Promise<SettingsViewState>;
  settingsSave(patch: {
    notificationsEnabled: boolean;
    quickAddEnabled: boolean;
    quickAddAccelerator: string;
  }): Promise<{ ok: boolean; error?: string; state?: SettingsViewState }>;
  settingsOpenWebNotifications(): Promise<void>;
  settingsReconnect(): Promise<void>;
  settingsClose(): Promise<void>;
  onSettingsState(cb: (state: SettingsViewState) => void): () => void;
}

const RESERVED_SINGLE_MOD_KEYS = new Set(['A', 'C', 'V', 'X', 'Z', 'W', 'Q']);

export function formatAcceleratorLabel(accelerator: string, platform = 'win32'): string {
  const isMac = platform === 'darwin';
  return accelerator
    .split('+')
    .map((part) => {
      const trimmed = part.trim();
      const lower = trimmed.toLowerCase();
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? 'Cmd' : 'Ctrl';
      if (lower === 'command' || lower === 'cmd') return 'Cmd';
      if (lower === 'control' || lower === 'ctrl') return 'Ctrl';
      if (lower === 'alt' || lower === 'option') return isMac ? 'Option' : 'Alt';
      return trimmed;
    })
    .join('+');
}

export function isReservedSingleModifierShortcut(accelerator: string): boolean {
  const parts = accelerator
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2) return false;
  const mod = parts[0]!.toLowerCase();
  const key = parts[1]!.toUpperCase();
  const isPrimaryMod =
    mod === 'commandorcontrol' || mod === 'cmdorctrl' || mod === 'command' || mod === 'cmd' || mod === 'control' || mod === 'ctrl';
  return isPrimaryMod && RESERVED_SINGLE_MOD_KEYS.has(key);
}

export function keyFromKeyboardEvent(event: KeyboardEvent): string | null {
  const mods: string[] = [];
  if (event.ctrlKey || event.metaKey) mods.push('CommandOrControl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (mods.length === 0) return null;

  const raw = event.key;
  if (['Control', 'Meta', 'Alt', 'Shift'].includes(raw)) return null;
  let main: string | null = null;
  if (/^[A-Za-z0-9]$/.test(raw)) main = raw.toUpperCase();
  else if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(raw)) main = raw.toUpperCase();
  else if (raw === ' ') main = 'Space';
  else if (typeof event.code === 'string') {
    const keyMatch = /^Key([A-Z])$/.exec(event.code);
    const digitMatch = /^Digit([0-9])$/.exec(event.code);
    if (keyMatch) main = keyMatch[1]!;
    else if (digitMatch) main = digitMatch[1]!;
  }
  if (!main) return null;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && RESERVED_SINGLE_MOD_KEYS.has(main)) {
    return null;
  }
  return `${mods.join('+')}+${main}`;
}

export function bootSettingsUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: SettingsBridge }).ludyDesktopBridge;
  if (!bridge) return;

  let defaultAcc = 'CommandOrControl+Shift+L';
  let currentPlatform = 'win32';
  let lastCanonicalAcc = defaultAcc;
  let lastDisplayedAcc = formatAcceleratorLabel(defaultAcc, currentPlatform);
  let busy = false;
  let signedIn = false;

  const headingEl = document.getElementById('settings-heading') as HTMLHeadingElement;
  const accountEl = document.getElementById('settings-account')!;
  const signedOutBox = document.getElementById('settings-signed-out');
  const reconnectBox = document.getElementById('settings-reconnect-box')!;
  const reconnectBtn = document.getElementById('settings-reconnect-btn') as HTMLButtonElement;
  const form = document.getElementById('settings-form') as HTMLFormElement;
  const notifyToggle = document.getElementById('notify-toggle') as HTMLInputElement;
  const openWebNotifyBtn = document.getElementById('open-web-notify-btn') as HTMLButtonElement;
  const quickAddToggle = document.getElementById('quick-add-toggle') as HTMLInputElement;
  const shortcutInput = document.getElementById('quick-add-shortcut') as HTMLInputElement;
  const shortcutResetBtn = document.getElementById('shortcut-reset-btn') as HTMLButtonElement;
  const shortcutErrorBox = document.getElementById('shortcut-error')!;
  const errorBox = document.getElementById('settings-error')!;
  const statusBox = document.getElementById('settings-status')!;
  const closeBtn = document.getElementById('settings-close') as HTMLButtonElement;
  const saveBtn = document.getElementById('settings-save') as HTMLButtonElement;

  const setError = (msg: string | null) => {
    if (msg) {
      errorBox.textContent = msg;
      errorBox.classList.remove('hidden');
      statusBox.classList.add('hidden');
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const renderState = (state: SettingsViewState) => {
    currentPlatform = state.platform;
    defaultAcc = state.defaultAccelerator;
    signedIn = Boolean(state.orgSlug);
    const osName = state.platform === 'darwin' ? 'macOS' : 'Windows';
    if (state.orgSlug) {
      const parts = [`Tổ chức: ${state.orgSlug}`, `Hệ điều hành: ${osName}`];
      if (state.serverHost) parts.push(`Máy chủ: ${state.serverHost}`);
      accountEl.textContent = parts.join(' · ');
      signedOutBox?.classList.add('hidden');
      if (state.reconnectNeeded) reconnectBox.classList.remove('hidden');
      else reconnectBox.classList.add('hidden');
    } else {
      accountEl.textContent = state.serverHost ? `Chưa đăng nhập vào Ludy · Máy chủ: ${state.serverHost}` : 'Chưa đăng nhập vào Ludy';
      signedOutBox?.classList.remove('hidden');
      reconnectBox.classList.add('hidden');
    }

    notifyToggle.checked = state.notificationsEnabled;
    notifyToggle.disabled = !state.orgSlug || !state.notificationsAvailable;
    openWebNotifyBtn.disabled = !state.orgSlug;

    quickAddToggle.checked = state.quickAddEnabled;
    quickAddToggle.disabled = !state.orgSlug || !state.notesAvailable;
    lastCanonicalAcc = state.quickAddAccelerator;
    lastDisplayedAcc = formatAcceleratorLabel(state.quickAddAccelerator, currentPlatform);
    shortcutInput.value = lastDisplayedAcc;
    shortcutInput.disabled = !state.orgSlug;
    shortcutResetBtn.disabled = !state.orgSlug;
    saveBtn.disabled = busy || !state.orgSlug;

    if (state.shortcutError) {
      shortcutErrorBox.textContent = state.shortcutError;
      shortcutErrorBox.classList.remove('hidden');
    } else {
      shortcutErrorBox.textContent = '';
      shortcutErrorBox.classList.add('hidden');
    }
  };

  shortcutInput.addEventListener('keydown', (event) => {
    if (event.key === 'Tab' || event.key === 'Escape' || event.key === 'Enter') return;
    if (event.key === 'Backspace' || event.key === 'Delete') return;
    const captured = keyFromKeyboardEvent(event);
    if (captured) {
      event.preventDefault();
      lastCanonicalAcc = captured;
      lastDisplayedAcc = formatAcceleratorLabel(captured, currentPlatform);
      shortcutInput.value = lastDisplayedAcc;
      shortcutInput.removeAttribute?.('aria-invalid');
    }
  });

  shortcutInput.addEventListener('input', () => {
    shortcutInput.removeAttribute?.('aria-invalid');
  });

  shortcutResetBtn.addEventListener('click', () => {
    lastCanonicalAcc = defaultAcc;
    lastDisplayedAcc = formatAcceleratorLabel(defaultAcc, currentPlatform);
    shortcutInput.value = lastDisplayedAcc;
    shortcutInput.removeAttribute?.('aria-invalid');
  });

  openWebNotifyBtn.addEventListener('click', () => void bridge.settingsOpenWebNotifications());
  reconnectBtn.addEventListener('click', () => void bridge.settingsReconnect());
  closeBtn.addEventListener('click', () => void bridge.settingsClose());

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      void bridge.settingsClose();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    shortcutInput.removeAttribute?.('aria-invalid');
    setError(null);
    statusBox.classList.add('hidden');

    if (!signedIn) {
      setError('Bạn chưa đăng nhập vào Ludy.');
      return;
    }

    const acceleratorToSave = shortcutInput.value === lastDisplayedAcc ? lastCanonicalAcc : shortcutInput.value.trim();
    if (isReservedSingleModifierShortcut(acceleratorToSave)) {
      shortcutInput.setAttribute?.('aria-invalid', 'true');
      setError('Không dùng phím tắt hệ thống phổ biến (Ctrl/Cmd + A, C, V, X, Z, W, Q). Hãy thêm Shift hoặc Alt.');
      shortcutInput.focus?.();
      return;
    }

    busy = true;
    saveBtn.disabled = true;
    try {
      const res = await bridge.settingsSave({
        notificationsEnabled: notifyToggle.checked,
        quickAddEnabled: quickAddToggle.checked,
        quickAddAccelerator: acceleratorToSave,
      });
      if (!res.ok) {
        if (res.state) renderState(res.state);
        const msg = res.error ?? 'Không lưu được cài đặt.';
        if (/phím tắt|phím /i.test(msg)) {
          shortcutInput.setAttribute?.('aria-invalid', 'true');
          shortcutInput.focus?.();
        }
        setError(msg);
        return;
      }
      if (res.state) renderState(res.state);
      statusBox.textContent = 'Đã lưu cài đặt.';
      statusBox.classList.remove('hidden');
    } finally {
      busy = false;
      saveBtn.disabled = !signedIn;
    }
  });

  bridge.onSettingsState((state) => {
    renderState(state);
  });

  void bridge.settingsInit().then((state) => {
    renderState(state);
    if (!notifyToggle.disabled) {
      notifyToggle.focus();
    } else if (!reconnectBox.classList.contains('hidden') && !reconnectBtn.disabled) {
      reconnectBtn.focus();
    } else if (!signedIn) {
      closeBtn.focus();
    } else {
      headingEl.focus();
    }
  });
}

if (typeof document !== 'undefined') {
  bootSettingsUi();
}
