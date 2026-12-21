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
  recordingHotkeysEnabled?: boolean;
  recordingBookmarkAccelerator?: string;
  recordingNoteAccelerator?: string;
  recordingPauseAccelerator?: string;
  defaultRecordingBookmarkAccelerator?: string;
  defaultRecordingNoteAccelerator?: string;
  defaultRecordingPauseAccelerator?: string;
  recordingHotkeyError?: string | null;
  recordingCaptureActive?: boolean;
  platform: string;
  shortcutError: string | null;
}

interface SettingsBridge {
  settingsInit(): Promise<SettingsViewState | null>;
  settingsSave(patch: {
    notificationsEnabled: boolean;
    quickAddEnabled: boolean;
    quickAddAccelerator: string;
    recordingHotkeysEnabled?: boolean;
    recordingBookmarkAccelerator?: string;
    recordingNoteAccelerator?: string;
    recordingPauseAccelerator?: string;
  }): Promise<{ ok: boolean; error?: string; state?: SettingsViewState }>;
  settingsOpenWebNotifications(): Promise<void>;
  settingsReconnect(): Promise<void>;
  settingsClose(): Promise<void>;
  onSettingsState(cb: (state: SettingsViewState) => void): () => void;
}

const RESERVED_SINGLE_MOD_KEYS = new Set(['A', 'C', 'V', 'X', 'Z', 'W', 'Q']);
const DEFAULT_QUICK_ADD_ACC = 'CommandOrControl+Shift+L';
const DEFAULT_REC_BOOKMARK_ACC = 'CommandOrControl+Alt+M';
const DEFAULT_REC_NOTE_ACC = 'CommandOrControl+Alt+N';
const DEFAULT_REC_PAUSE_ACC = 'CommandOrControl+Alt+P';
const MAX_ORG_SLUG_CP = 120;
const MAX_SERVER_HOST_CP = 256;
const MAX_ACCELERATOR_CP = 128;
const MAX_ERROR_TEXT_CP = 320;
const LINE_SEPARATOR_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const UNSAFE_UNICODE_RE =
  /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

type SupportedPlatform = 'darwin' | 'win32' | 'linux';

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

function sanitizeDisplayText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  if (typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) return '';
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0) return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(LINE_SEPARATOR_RE, ' ')
    .replace(UNSAFE_UNICODE_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) return '';
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= limit) return cleaned;
  return codePoints.slice(0, limit).join('').trimEnd();
}

function sanitizeAcceleratorText(raw: unknown): string {
  return sanitizeDisplayText(raw, MAX_ACCELERATOR_CP);
}

function sanitizeAcceleratorOrFallback(raw: unknown, fallback: string): string {
  const cleaned = sanitizeAcceleratorText(raw);
  return formatAcceleratorLabel(cleaned).length > 0 ? cleaned : fallback;
}

function normalizePlatform(platform: unknown): SupportedPlatform {
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') {
    return platform;
  }
  return 'win32';
}

function hasSignedInOrg(state: Pick<SettingsViewState, 'orgSlug'> | null | undefined): boolean {
  if (!state || typeof state !== 'object') return false;
  return sanitizeDisplayText(state.orgSlug, MAX_ORG_SLUG_CP).length > 0;
}

export function formatAcceleratorLabel(accelerator: string, platform = 'win32'): string {
  const cleaned = sanitizeAcceleratorText(accelerator);
  if (!cleaned) return '';
  const isMac = normalizePlatform(platform) === 'darwin';
  return cleaned
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? 'Cmd' : 'Ctrl';
      if (lower === 'command' || lower === 'cmd') return 'Cmd';
      if (lower === 'control' || lower === 'ctrl') return 'Ctrl';
      if (lower === 'alt' || lower === 'option') return isMac ? 'Option' : 'Alt';
      return part;
    })
    .join('+');
}

export function isReservedSingleModifierShortcut(accelerator: string): boolean {
  const cleaned = sanitizeAcceleratorText(accelerator);
  if (!cleaned) return false;
  const parts = cleaned
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2) return false;
  const key = parts[parts.length - 1]!.toUpperCase();
  if (!RESERVED_SINGLE_MOD_KEYS.has(key)) return false;

  const modTokens = parts.slice(0, -1);
  const isSinglePrimaryOnPlatform = (isMac: boolean): boolean => {
    const mods = new Set(
      modTokens.map((raw) => {
        const lower = raw.toLowerCase();
        if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? 'command' : 'control';
        if (lower === 'command' || lower === 'cmd') return 'command';
        if (lower === 'control' || lower === 'ctrl') return 'control';
        if (lower === 'meta' || lower === 'super') return 'super';
        if (lower === 'alt' || lower === 'option') return 'alt';
        if (lower === 'shift') return 'shift';
        return lower;
      }),
    );
    if (mods.size !== 1) return false;
    const [onlyMod] = mods;
    return onlyMod === 'command' || onlyMod === 'control' || onlyMod === 'super';
  };

  return isSinglePrimaryOnPlatform(true) || isSinglePrimaryOnPlatform(false);
}

function isImeComposing(event: KeyboardEvent): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229;
}

export function scopeKeyFor(state: Pick<SettingsViewState, 'serverHost' | 'orgSlug'> | null | undefined): string {
  if (!state || typeof state !== 'object') return JSON.stringify(['', '']);
  const sanitizedHost = sanitizeDisplayText(state.serverHost, MAX_SERVER_HOST_CP).toLowerCase();
  const sanitizedSlug = sanitizeDisplayText(state.orgSlug, MAX_ORG_SLUG_CP);
  return JSON.stringify([sanitizedHost, sanitizedSlug]);
}

export function keyFromKeyboardEvent(event: KeyboardEvent): string | null {
  if (isImeComposing(event)) return null;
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
  else if (raw === ' ' || raw === 'Spacebar' || event.code === 'Space') main = 'Space';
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

const SPECIAL_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    ENTER: 'RETURN',
    SPACEBAR: 'SPACE',
    ESC: 'ESCAPE',
  }),
);

export function acceleratorConflictSignature(accelerator: string, platform = 'win32'): string {
  const cleaned = sanitizeAcceleratorText(accelerator);
  if (!cleaned) return '';
  const isMac = normalizePlatform(platform) === 'darwin';
  const parts = cleaned
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2) return parts.length === 1 ? parts[0]!.toLowerCase() : '';
  const rawMain = parts[parts.length - 1]!.toUpperCase();
  const main = Object.hasOwn(SPECIAL_KEY_ALIASES, rawMain) ? SPECIAL_KEY_ALIASES[rawMain]! : rawMain;
  const mods = Array.from(
    new Set(
      parts.slice(0, -1).map((raw) => {
        const lower = raw.toLowerCase();
        if (lower === 'commandorcontrol' || lower === 'cmdorctrl') return isMac ? 'Command' : 'Control';
        if (lower === 'command' || lower === 'cmd') return 'Command';
        if (lower === 'control' || lower === 'ctrl') return 'Control';
        if (lower === 'alt' || lower === 'option') return 'Alt';
        if (lower === 'shift') return 'Shift';
        if (lower === 'super' || lower === 'meta') return 'Super';
        return lower;
      }),
    ),
  ).sort();
  return `${mods.join('+')}+${main}`;
}

export interface ShortcutValidationField {
  readonly id: string;
  readonly label: string;
  readonly value: string;
}

export interface ShortcutConflictPreview {
  readonly kind: 'reserved' | 'duplicate';
  readonly invalidIds: readonly string[];
  readonly message: string;
}

/** Validates shortcut inputs for OS-reserved single-modifier keys and cross-field duplicates (#9855). */
export function validateHotkeyConflicts(
  fields: readonly ShortcutValidationField[],
  platform = 'win32',
): ShortcutConflictPreview | null {
  const reservedIds: string[] = [];
  for (const entry of fields) {
    if (isReservedSingleModifierShortcut(entry.value)) {
      reservedIds.push(entry.id);
    }
  }
  if (reservedIds.length > 0) {
    return {
      kind: 'reserved',
      invalidIds: reservedIds,
      message: 'Không dùng phím tắt hệ thống phổ biến (Ctrl/Cmd + A, C, V, X, Z, W, Q). Hãy thêm Shift hoặc Alt.',
    };
  }

  const normalizedPlatform = normalizePlatform(platform);
  if (fields.length > 1) {
    const seen = new Map<string, ShortcutValidationField>();
    let firstMessage: string | null = null;
    const invalidIds: string[] = [];
    const invalidSet = new Set<string>();
    for (const entry of fields) {
      const cleaned = sanitizeAcceleratorText(entry.value);
      if (!cleaned) continue;
      const sig = acceleratorConflictSignature(cleaned, normalizedPlatform);
      if (!sig) continue;
      const existing = seen.get(sig);
      if (existing) {
        if (firstMessage === null) {
          firstMessage = `Phím tắt ${entry.label} không được trùng với phím tắt ${existing.label}.`;
        }
        if (!invalidSet.has(entry.id)) {
          invalidSet.add(entry.id);
          invalidIds.push(entry.id);
        }
        if (!invalidSet.has(existing.id)) {
          invalidSet.add(existing.id);
          invalidIds.push(existing.id);
        }
      } else {
        seen.set(sig, entry);
      }
    }
    if (firstMessage !== null) {
      return {
        kind: 'duplicate',
        invalidIds,
        message: firstMessage,
      };
    }
  }

  return null;
}

interface ShortcutFieldController {
  readonly id: string;
  readonly inputEl: HTMLInputElement | null;
  readonly label: string;
  sync(accelerator: string, defaultAccelerator: string, platform: string, disabled: boolean, preserveValue?: boolean): void;
  resetToDefault(): void;
  valueToSave(): string;
  setInvalid(invalid: boolean): void;
  setDisabled(disabled: boolean): void;
  clearInvalid(): void;
  markInvalid(): void;
  dispose(): void;
}

function createShortcutFieldController(options: {
  id: string;
  label: string;
  inputEl: HTMLInputElement | null;
  resetBtn: HTMLButtonElement | null;
  initialDefault: string;
  canEdit: () => boolean;
  onChange: () => void;
}): ShortcutFieldController {
  const { id, label, inputEl, resetBtn, canEdit, onChange } = options;
  let defaultAcc = sanitizeAcceleratorOrFallback(options.initialDefault, options.initialDefault);
  let currentPlatform: SupportedPlatform = 'win32';
  let lastCanonicalAcc = defaultAcc;
  let lastDisplayedAcc = formatAcceleratorLabel(defaultAcc, currentPlatform);
  let fieldDisposed = false;

  const resetToDefault = (): void => {
    lastCanonicalAcc = defaultAcc;
    lastDisplayedAcc = formatAcceleratorLabel(defaultAcc, currentPlatform);
    if (inputEl) {
      inputEl.value = lastDisplayedAcc;
      inputEl.removeAttribute?.('aria-invalid');
    }
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (fieldDisposed || !canEdit()) return;
    if (isImeComposing(event)) return;
    if (event.key === 'Tab' || event.key === 'Escape' || event.key === 'Enter') return;
    if (event.key === 'Backspace' || event.key === 'Delete') return;
    const captured = keyFromKeyboardEvent(event);
    if (event.repeat) {
      if (captured) event.preventDefault();
      return;
    }
    if (captured) {
      event.preventDefault();
      lastCanonicalAcc = captured;
      lastDisplayedAcc = formatAcceleratorLabel(captured, currentPlatform);
      if (inputEl) {
        inputEl.value = lastDisplayedAcc;
        inputEl.removeAttribute?.('aria-invalid');
      }
      onChange();
    }
  };

  const onInput = () => {
    if (fieldDisposed || !canEdit()) return;
    inputEl?.removeAttribute?.('aria-invalid');
    onChange();
  };

  const onResetClick = () => {
    if (fieldDisposed || !canEdit()) return;
    resetToDefault();
    onChange();
  };

  inputEl?.addEventListener('keydown', onKeydown);
  inputEl?.addEventListener('input', onInput);
  resetBtn?.addEventListener('click', onResetClick);

  return {
    id,
    inputEl,
    label,
    sync(accelerator, nextDefault, platform, disabled, preserveValue = false) {
      const safePlatform = normalizePlatform(platform);
      currentPlatform = safePlatform;
      defaultAcc = sanitizeAcceleratorOrFallback(nextDefault, options.initialDefault);
      if (!preserveValue) {
        lastCanonicalAcc = sanitizeAcceleratorOrFallback(accelerator, defaultAcc);
        lastDisplayedAcc = formatAcceleratorLabel(lastCanonicalAcc, safePlatform);
        if (inputEl) {
          inputEl.value = lastDisplayedAcc;
        }
      }
      if (inputEl) {
        inputEl.disabled = disabled;
      }
      if (resetBtn) {
        resetBtn.disabled = disabled;
      }
    },
    resetToDefault,
    valueToSave() {
      if (!inputEl) return sanitizeAcceleratorText(lastCanonicalAcc);
      const rawValue = typeof inputEl.value === 'string' ? inputEl.value : '';
      const selected = rawValue === lastDisplayedAcc ? lastCanonicalAcc : rawValue;
      return sanitizeAcceleratorText(selected);
    },
    setInvalid(invalid: boolean) {
      if (invalid) inputEl?.setAttribute?.('aria-invalid', 'true');
      else inputEl?.removeAttribute?.('aria-invalid');
    },
    setDisabled(disabled: boolean) {
      if (inputEl) inputEl.disabled = disabled;
      if (resetBtn) resetBtn.disabled = disabled;
    },
    clearInvalid() {
      inputEl?.removeAttribute?.('aria-invalid');
    },
    markInvalid() {
      inputEl?.setAttribute?.('aria-invalid', 'true');
      inputEl?.focus?.();
    },
    dispose() {
      if (fieldDisposed) return;
      fieldDisposed = true;
      inputEl?.removeEventListener?.('keydown', onKeydown);
      inputEl?.removeEventListener?.('input', onInput);
      resetBtn?.removeEventListener?.('click', onResetClick);
    },
  };
}

export function bootSettingsUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: SettingsBridge }).ludyDesktopBridge;
  if (!bridge || typeof bridge !== 'object') return;

  let currentPlatform: SupportedPlatform = 'win32';
  let lastPlatform: SupportedPlatform | null = null;
  let busy = false;
  let signedIn = false;
  let notificationsAvailable = false;
  let notesAvailable = false;
  let lastServerRecordingHotkeysEnabled = false;
  let dirty = false;
  let activeScopeKey: string | null = null;
  let saveSeq = 0;
  let receivedPushedState = false;
  let initialFocusApplied = false;
  let disposed = false;
  const inFlightActions = new Set<string>();
  const markDirty = () => {
    dirty = true;
  };
  const canEdit = () => !disposed && signedIn && !busy;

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
  const recordingHotkeysToggle = document.getElementById('recording-hotkeys-toggle') as HTMLInputElement | null;
  const recordingBookmarkInput = document.getElementById('recording-bookmark-shortcut') as HTMLInputElement | null;
  const recordingBookmarkResetBtn = document.getElementById('recording-bookmark-reset-btn') as HTMLButtonElement | null;
  const recordingNoteInput = document.getElementById('recording-note-shortcut') as HTMLInputElement | null;
  const recordingNoteResetBtn = document.getElementById('recording-note-reset-btn') as HTMLButtonElement | null;
  const recordingPauseInput = document.getElementById('recording-pause-shortcut') as HTMLInputElement | null;
  const recordingPauseResetBtn = document.getElementById('recording-pause-reset-btn') as HTMLButtonElement | null;
  const recordingHotkeysStatusEl = document.getElementById('recording-hotkeys-status');
  const recordingHotkeysErrorBox = document.getElementById('recording-hotkeys-error');
  const hotkeyConflictPreviewBox = document.getElementById('hotkey-conflict-preview');
  const resetAllHotkeysBtn = document.getElementById('hotkeys-reset-all-btn') as HTMLButtonElement | null;
  const errorBox = document.getElementById('settings-error')!;
  const statusBox = document.getElementById('settings-status')!;
  const closeBtn = document.getElementById('settings-close') as HTMLButtonElement;
  const saveBtn = document.getElementById('settings-save') as HTMLButtonElement;

  let allFields: ShortcutFieldController[] = [];

  const setError = (msg: string | null) => {
    const safeMsg = msg ? sanitizeDisplayText(msg, MAX_ERROR_TEXT_CP) : '';
    if (safeMsg) {
      errorBox.textContent = safeMsg;
      errorBox.classList.remove('hidden');
      statusBox.textContent = '';
      statusBox.classList.add('hidden');
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const clearStatus = () => {
    statusBox.textContent = '';
    statusBox.classList.add('hidden');
  };

  const clearConflictPreview = () => {
    if (hotkeyConflictPreviewBox) {
      hotkeyConflictPreviewBox.textContent = '';
      hotkeyConflictPreviewBox.classList.add('hidden');
    }
  };

  const updateHotkeyConflictPreview = (): ShortcutConflictPreview | null => {
    if (!signedIn) {
      for (const field of allFields) field.clearInvalid();
      clearConflictPreview();
      return null;
    }
    const conflict = validateHotkeyConflicts(
      allFields.map((field) => ({ id: field.id, label: field.label, value: field.valueToSave() })),
      currentPlatform,
    );
    const invalidSet = new Set(conflict?.invalidIds ?? []);
    for (const field of allFields) {
      field.setInvalid(invalidSet.has(field.id));
    }
    if (hotkeyConflictPreviewBox) {
      if (conflict) {
        hotkeyConflictPreviewBox.textContent = conflict.message;
        hotkeyConflictPreviewBox.classList.remove('hidden');
      } else {
        clearConflictPreview();
      }
    }
    return conflict;
  };

  const onShortcutChange = () => {
    if (!canEdit()) return;
    markDirty();
    setError(null);
    clearStatus();
    updateHotkeyConflictPreview();
  };

  const onToggleChange = () => {
    if (!canEdit()) return;
    markDirty();
    setError(null);
    clearStatus();
  };

  const quickAddField = createShortcutFieldController({
    id: 'quick-add',
    label: 'Lưu nhanh',
    inputEl: shortcutInput,
    resetBtn: shortcutResetBtn,
    initialDefault: DEFAULT_QUICK_ADD_ACC,
    canEdit,
    onChange: onShortcutChange,
  });
  const recordingBookmarkField = createShortcutFieldController({
    id: 'recording-bookmark',
    label: 'Đánh dấu',
    inputEl: recordingBookmarkInput,
    resetBtn: recordingBookmarkResetBtn,
    initialDefault: DEFAULT_REC_BOOKMARK_ACC,
    canEdit,
    onChange: onShortcutChange,
  });
  const recordingNoteField = createShortcutFieldController({
    id: 'recording-note',
    label: 'Ghi chú nhanh',
    inputEl: recordingNoteInput,
    resetBtn: recordingNoteResetBtn,
    initialDefault: DEFAULT_REC_NOTE_ACC,
    canEdit,
    onChange: onShortcutChange,
  });
  const recordingPauseField = createShortcutFieldController({
    id: 'recording-pause',
    label: 'Tạm dừng/Tiếp tục',
    inputEl: recordingPauseInput,
    resetBtn: recordingPauseResetBtn,
    initialDefault: DEFAULT_REC_PAUSE_ACC,
    canEdit,
    onChange: onShortcutChange,
  });
  const fieldControllers: ShortcutFieldController[] = [
    quickAddField,
    recordingBookmarkField,
    recordingNoteField,
    recordingPauseField,
  ];
  const hasRecordingSection = Boolean(
    recordingHotkeysToggle && recordingBookmarkInput && recordingNoteInput && recordingPauseInput,
  );
  allFields = hasRecordingSection ? fieldControllers : [quickAddField];

  const syncControlDisabledState = () => {
    const editable = signedIn && !busy;
    notifyToggle.disabled = !editable || !notificationsAvailable;
    openWebNotifyBtn.disabled = !signedIn;
    quickAddToggle.disabled = !editable || !notesAvailable;
    if (recordingHotkeysToggle) {
      recordingHotkeysToggle.disabled = !editable;
    }
    for (const field of fieldControllers) {
      field.setDisabled(!editable);
    }
    saveBtn.disabled = !editable;
    if (busy) {
      saveBtn.setAttribute?.('aria-busy', 'true');
    } else {
      saveBtn.removeAttribute?.('aria-busy');
    }
    if (resetAllHotkeysBtn) {
      resetAllHotkeysBtn.disabled = !editable;
    }
  };

  const runBridgeAction = (key: string, fn: () => Promise<void> | void): void => {
    if (disposed || inFlightActions.has(key)) return;
    inFlightActions.add(key);
    void new Promise<void>((resolve) => {
      resolve(fn());
    })
      .catch(() => undefined)
      .finally(() => {
        inFlightActions.delete(key);
      });
  };

  const renderState = (
    state: SettingsViewState,
    options: { preserveEdits?: boolean; saveError?: string | undefined } = {},
  ) => {
    const safeOrgSlug = sanitizeDisplayText(state.orgSlug, MAX_ORG_SLUG_CP);
    const safeServerHost = sanitizeDisplayText(state.serverHost, MAX_SERVER_HOST_CP);
    const safeRecordingHotkeyError = sanitizeDisplayText(state.recordingHotkeyError, MAX_ERROR_TEXT_CP);
    const safeShortcutError = sanitizeDisplayText(state.shortcutError, MAX_ERROR_TEXT_CP);
    const safeSaveError = sanitizeDisplayText(options.saveError, MAX_ERROR_TEXT_CP);
    const nextPlatform = normalizePlatform(state.platform);
    const platformChanged = lastPlatform !== null && lastPlatform !== nextPlatform;
    lastPlatform = nextPlatform;

    const nextScopeKey = scopeKeyFor(state);
    const scopeChanged = activeScopeKey !== nextScopeKey;
    const isSignedIn = safeOrgSlug.length > 0;
    const resetTransientState = scopeChanged || !isSignedIn;
    activeScopeKey = nextScopeKey;

    if (resetTransientState) {
      dirty = false;
      busy = false;
      lastServerRecordingHotkeysEnabled = false;
      saveSeq += 1;
      setError(null);
      clearStatus();
      clearConflictPreview();
      for (const field of allFields) field.clearInvalid();
    }

    const preserveEdits = options.preserveEdits === true && isSignedIn && !scopeChanged;
    const prevServerRecordingHotkeysEnabled = lastServerRecordingHotkeysEnabled;
    lastServerRecordingHotkeysEnabled = state.recordingHotkeysEnabled === true;
    currentPlatform = nextPlatform;
    signedIn = isSignedIn;
    notificationsAvailable = state.notificationsAvailable === true;
    notesAvailable = state.notesAvailable === true;
    const osName = nextPlatform === 'darwin' ? 'macOS' : nextPlatform === 'linux' ? 'Linux' : 'Windows';
    if (isSignedIn) {
      const parts = [`Tổ chức: ${safeOrgSlug}`, `Hệ điều hành: ${osName}`];
      if (safeServerHost) parts.push(`Máy chủ: ${safeServerHost}`);
      accountEl.textContent = parts.join(' · ');
      signedOutBox?.classList.add('hidden');
      if (state.reconnectNeeded === true) reconnectBox.classList.remove('hidden');
      else reconnectBox.classList.add('hidden');
    } else {
      accountEl.textContent = safeServerHost ? `Chưa đăng nhập vào Ludy · Máy chủ: ${safeServerHost}` : 'Chưa đăng nhập vào Ludy';
      signedOutBox?.classList.remove('hidden');
      reconnectBox.classList.add('hidden');
    }

    if (!preserveEdits) {
      notifyToggle.checked = state.notificationsEnabled === true;
      quickAddToggle.checked = state.quickAddEnabled === true;
      if (recordingHotkeysToggle) {
        recordingHotkeysToggle.checked = state.recordingHotkeysEnabled === true;
      }
    } else {
      if (safeShortcutError && state.quickAddEnabled === false) {
        quickAddToggle.checked = false;
      }
      if (
        recordingHotkeysToggle &&
        safeRecordingHotkeyError &&
        state.recordingHotkeysEnabled === false &&
        (prevServerRecordingHotkeysEnabled || (safeSaveError.length > 0 && safeSaveError === safeRecordingHotkeyError))
      ) {
        recordingHotkeysToggle.checked = false;
      }
    }

    const fieldDisabled = !signedIn || busy;
    const defaultQuickAdd = sanitizeAcceleratorOrFallback(state.defaultAccelerator, DEFAULT_QUICK_ADD_ACC);
    const quickAddAcc = sanitizeAcceleratorOrFallback(state.quickAddAccelerator, defaultQuickAdd);
    const defaultBookmark = sanitizeAcceleratorOrFallback(
      state.defaultRecordingBookmarkAccelerator,
      DEFAULT_REC_BOOKMARK_ACC,
    );
    const bookmarkAcc = sanitizeAcceleratorOrFallback(state.recordingBookmarkAccelerator, defaultBookmark);
    const defaultNote = sanitizeAcceleratorOrFallback(state.defaultRecordingNoteAccelerator, DEFAULT_REC_NOTE_ACC);
    const noteAcc = sanitizeAcceleratorOrFallback(state.recordingNoteAccelerator, defaultNote);
    const defaultPause = sanitizeAcceleratorOrFallback(state.defaultRecordingPauseAccelerator, DEFAULT_REC_PAUSE_ACC);
    const pauseAcc = sanitizeAcceleratorOrFallback(state.recordingPauseAccelerator, defaultPause);

    quickAddField.sync(quickAddAcc, defaultQuickAdd, currentPlatform, fieldDisabled, preserveEdits);
    recordingBookmarkField.sync(bookmarkAcc, defaultBookmark, currentPlatform, fieldDisabled, preserveEdits);
    recordingNoteField.sync(noteAcc, defaultNote, currentPlatform, fieldDisabled, preserveEdits);
    recordingPauseField.sync(pauseAcc, defaultPause, currentPlatform, fieldDisabled, preserveEdits);

    if (recordingHotkeysStatusEl) {
      if (isSignedIn && state.recordingHotkeysEnabled === true) {
        recordingHotkeysStatusEl.textContent =
          state.recordingCaptureActive === true
            ? 'Đang bật cho phiên ghi âm hiện tại.'
            : 'Đã bật sẵn. Phím tắt chỉ kích hoạt khi bắt đầu ghi âm.';
        recordingHotkeysStatusEl.classList.remove('hidden');
      } else {
        recordingHotkeysStatusEl.textContent = '';
        recordingHotkeysStatusEl.classList.add('hidden');
      }
    }

    if (recordingHotkeysErrorBox) {
      if (isSignedIn && safeRecordingHotkeyError) {
        recordingHotkeysErrorBox.textContent = safeRecordingHotkeyError;
        recordingHotkeysErrorBox.classList.remove('hidden');
      } else {
        recordingHotkeysErrorBox.textContent = '';
        recordingHotkeysErrorBox.classList.add('hidden');
      }
    }

    syncControlDisabledState();

    if (isSignedIn && safeShortcutError) {
      shortcutErrorBox.textContent = safeShortcutError;
      shortcutErrorBox.classList.remove('hidden');
    } else {
      shortcutErrorBox.textContent = '';
      shortcutErrorBox.classList.add('hidden');
    }

    if (!preserveEdits || !isSignedIn || platformChanged) {
      updateHotkeyConflictPreview();
    }
  };

  notifyToggle.addEventListener('change', onToggleChange);
  quickAddToggle.addEventListener('change', onToggleChange);
  recordingHotkeysToggle?.addEventListener('change', onToggleChange);

  const onResetAllClick = () => {
    if (!canEdit()) return;
    for (const field of allFields) {
      field.resetToDefault();
    }
    markDirty();
    setError(null);
    updateHotkeyConflictPreview();
    statusBox.textContent = 'Đã khôi phục tất cả phím tắt về mặc định. Nhấn Lưu cài đặt để áp dụng.';
    statusBox.classList.remove('hidden');
  };
  resetAllHotkeysBtn?.addEventListener('click', onResetAllClick);

  const onOpenWebNotifyClick = () => {
    if (disposed || !signedIn) return;
    runBridgeAction('open-web-notify', () => bridge.settingsOpenWebNotifications());
  };
  const onReconnectClick = () => {
    if (disposed) return;
    runBridgeAction('reconnect', () => bridge.settingsReconnect());
  };
  const onCloseClick = () => {
    if (disposed) return;
    runBridgeAction('close', () => bridge.settingsClose());
  };
  openWebNotifyBtn.addEventListener('click', onOpenWebNotifyClick);
  reconnectBtn.addEventListener('click', onReconnectClick);
  closeBtn.addEventListener('click', onCloseClick);

  const onWindowKeydown = (event: KeyboardEvent) => {
    if (disposed || isImeComposing(event) || event.repeat || busy) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      runBridgeAction('close', () => bridge.settingsClose());
    }
  };
  window.addEventListener('keydown', onWindowKeydown);

  const onFormSubmit = async (event: Event) => {
    if (disposed) return;
    event.preventDefault();
    if (busy) return;
    for (const field of allFields) field.clearInvalid();
    setError(null);
    clearStatus();

    if (!signedIn) {
      setError('Bạn chưa đăng nhập vào Ludy.');
      return;
    }

    const conflict = updateHotkeyConflictPreview();
    if (conflict) {
      clearConflictPreview();
      const firstInvalid = allFields.find((field) => field.id === conflict.invalidIds[0]);
      firstInvalid?.markInvalid();
      setError(conflict.message);
      return;
    }

    const reqScope = activeScopeKey;
    const reqSeq = ++saveSeq;
    busy = true;
    syncControlDisabledState();
    try {
      const res = await bridge.settingsSave({
        notificationsEnabled: notifyToggle.checked,
        quickAddEnabled: quickAddToggle.checked,
        quickAddAccelerator: quickAddField.valueToSave(),
        ...(hasRecordingSection
          ? {
              recordingHotkeysEnabled: Boolean(recordingHotkeysToggle?.checked),
              recordingBookmarkAccelerator: recordingBookmarkField.valueToSave(),
              recordingNoteAccelerator: recordingNoteField.valueToSave(),
              recordingPauseAccelerator: recordingPauseField.valueToSave(),
            }
          : {}),
      });
      if (disposed || reqScope !== activeScopeKey || reqSeq !== saveSeq) return;
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        setError('Không lưu được cài đặt. Hãy thử lại.');
        return;
      }
      const validResState =
        res.state && typeof res.state === 'object' && !Array.isArray(res.state) ? res.state : null;
      if (!res.ok) {
        const safeResError = sanitizeDisplayText(res.error, MAX_ERROR_TEXT_CP);
        if (validResState) {
          const resScope = scopeKeyFor(validResState);
          renderState(validResState, { preserveEdits: dirty, saveError: safeResError || undefined });
          if (resScope !== reqScope || !hasSignedInOrg(validResState)) {
            return;
          }
        }
        busy = false;
        syncControlDisabledState();
        const msg = (safeResError || 'Không lưu được cài đặt.').normalize('NFC');
        if (/^Phím tắt Đánh dấu\b/iu.test(msg) && hasRecordingSection) {
          recordingBookmarkField.markInvalid();
        } else if (/^Phím tắt Ghi chú nhanh\b/iu.test(msg) && hasRecordingSection) {
          recordingNoteField.markInvalid();
        } else if (/^Phím tắt (?:Tạm dừng|Bắt đầu\/Dừng ghi\b)/iu.test(msg) && hasRecordingSection) {
          recordingPauseField.markInvalid();
        } else if (/phím tắt|phím /iu.test(msg)) {
          quickAddField.markInvalid();
        }
        setError(msg);
        return;
      }
      if (validResState) {
        const resScope = scopeKeyFor(validResState);
        renderState(validResState, { preserveEdits: false });
        if (resScope !== reqScope || !hasSignedInOrg(validResState)) return;
      } else {
        for (const field of allFields) field.clearInvalid();
        clearConflictPreview();
        updateHotkeyConflictPreview();
      }
      dirty = false;
      statusBox.textContent = 'Đã lưu cài đặt.';
      statusBox.classList.remove('hidden');
    } catch {
      if (disposed || reqScope !== activeScopeKey || reqSeq !== saveSeq) return;
      setError('Không lưu được cài đặt. Hãy thử lại.');
    } finally {
      if (!disposed && reqScope === activeScopeKey && reqSeq === saveSeq) {
        busy = false;
        syncControlDisabledState();
      }
    }
  };
  form.addEventListener('submit', onFormSubmit);

  const applyInitialFocus = () => {
    if (initialFocusApplied) return;
    initialFocusApplied = true;
    if (!notifyToggle.disabled) {
      notifyToggle.focus();
    } else if (!reconnectBox.classList.contains('hidden') && !reconnectBtn.disabled) {
      reconnectBtn.focus();
    } else if (!signedIn) {
      closeBtn.focus();
    } else {
      headingEl.focus();
    }
  };

  let unsubscribeState: (() => void) | null = null;
  if (typeof bridge.onSettingsState === 'function') {
    try {
      const maybeUnsub = bridge.onSettingsState((state) => {
        if (disposed || !state || typeof state !== 'object' || Array.isArray(state)) return;
        receivedPushedState = true;
        renderState(state, { preserveEdits: dirty || busy });
        applyInitialFocus();
      });
      if (typeof maybeUnsub === 'function') {
        unsubscribeState = maybeUnsub;
      }
    } catch {
      unsubscribeState = null;
    }
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    inFlightActions.clear();
    if (typeof unsubscribeState === 'function') {
      try {
        unsubscribeState();
      } catch {
        // Ignore teardown errors from preload bridge.
      }
      unsubscribeState = null;
    }
    for (const field of fieldControllers) {
      field.dispose();
    }
    notifyToggle.removeEventListener?.('change', onToggleChange);
    quickAddToggle.removeEventListener?.('change', onToggleChange);
    recordingHotkeysToggle?.removeEventListener?.('change', onToggleChange);
    resetAllHotkeysBtn?.removeEventListener?.('click', onResetAllClick);
    openWebNotifyBtn.removeEventListener?.('click', onOpenWebNotifyClick);
    reconnectBtn.removeEventListener?.('click', onReconnectClick);
    closeBtn.removeEventListener?.('click', onCloseClick);
    form.removeEventListener?.('submit', onFormSubmit);
    window.removeEventListener?.('keydown', onWindowKeydown);
    window.removeEventListener?.('pagehide', dispose);
    window.removeEventListener?.('beforeunload', dispose);
  };
  window.addEventListener?.('pagehide', dispose);
  window.addEventListener?.('beforeunload', dispose);

  void Promise.resolve()
    .then(() => {
      if (disposed) return null;
      return bridge.settingsInit();
    })
    .then((state) => {
      if (disposed) return;
      if (receivedPushedState) {
        applyInitialFocus();
        return;
      }
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new Error('EMPTY_SETTINGS_STATE');
      }
      dirty = false;
      renderState(state, { preserveEdits: false });
      applyInitialFocus();
    })
    .catch(() => {
      if (disposed || receivedPushedState) return;
      signedIn = false;
      busy = false;
      notificationsAvailable = false;
      notesAvailable = false;
      syncControlDisabledState();
      setError('Không tải được cài đặt. Hãy đóng và mở lại cửa sổ Cài đặt.');
      if (!initialFocusApplied) {
        initialFocusApplied = true;
        closeBtn.focus();
      }
    });
}

if (typeof document !== 'undefined') {
  bootSettingsUi();
}
