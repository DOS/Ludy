// SPDX-License-Identifier: AGPL-3.0-only
// Desktop Settings window DOM controller (ludy-desktop://ui/settings.html).

export interface SettingsViewState {
  orgSlug: string | null;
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

function keyFromKeyboardEvent(event: KeyboardEvent): string | null {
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
  if (!main) return null;
  return `${mods.join('+')}+${main}`;
}

export function bootSettingsUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: SettingsBridge }).ludyDesktopBridge;
  if (!bridge) return;

  let defaultAcc = 'CommandOrControl+Shift+L';
  let busy = false;
  let signedIn = false;

  const headingEl = document.getElementById('settings-heading') as HTMLHeadingElement;
  const accountEl = document.getElementById('settings-account')!;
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
    defaultAcc = state.defaultAccelerator;
    signedIn = Boolean(state.orgSlug);
    const osName = state.platform === 'darwin' ? 'macOS' : 'Windows';
    accountEl.textContent = state.orgSlug
      ? `Tổ chức: ${state.orgSlug} · Hệ điều hành: ${osName}`
      : 'Chưa đăng nhập vào Ludy';

    if (state.reconnectNeeded) reconnectBox.classList.remove('hidden');
    else reconnectBox.classList.add('hidden');

    notifyToggle.checked = state.notificationsEnabled;
    notifyToggle.disabled = !state.orgSlug || !state.notificationsAvailable;
    openWebNotifyBtn.disabled = !state.orgSlug;

    quickAddToggle.checked = state.quickAddEnabled;
    quickAddToggle.disabled = !state.orgSlug || !state.notesAvailable;
    shortcutInput.value = state.quickAddAccelerator;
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
      shortcutInput.value = captured;
    }
  });

  shortcutResetBtn.addEventListener('click', () => {
    shortcutInput.value = defaultAcc;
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
    setError(null);
    statusBox.classList.add('hidden');
    busy = true;
    saveBtn.disabled = true;
    try {
      const res = await bridge.settingsSave({
        notificationsEnabled: notifyToggle.checked,
        quickAddEnabled: quickAddToggle.checked,
        quickAddAccelerator: shortcutInput.value,
      });
      if (!res.ok) {
        if (res.state) renderState(res.state);
        setError(res.error ?? 'Không lưu được cài đặt.');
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
    } else {
      headingEl.focus();
    }
  });
}

if (typeof document !== 'undefined') {
  bootSettingsUi();
}
