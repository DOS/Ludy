// SPDX-License-Identifier: AGPL-3.0-only
// Desktop Settings window DOM controller (ludy-desktop://ui/settings.html).

export interface SettingsViewState {
  orgSlug: string | null;
  userId?: string | null;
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
const MAX_USER_ID_CP = 128;
const MAX_SERVER_HOST_CP = 256;
const MAX_ACCELERATOR_CP = 128;
const MAX_ERROR_TEXT_CP = 320;
const LINE_SEPARATOR_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const UNSAFE_UNICODE_RE =
  /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const MODIFIER_TOKENS = new Set([
  'commandorcontrol',
  'cmdorctrl',
  'command',
  'cmd',
  'control',
  'ctrl',
  'alt',
  'option',
  'altgr',
  'shift',
  'super',
  'meta',
]);

type SupportedPlatform = 'darwin' | 'win32' | 'linux';

interface SettingsStateSnapshot {
  readonly orgSlug: string | null;
  readonly userId: string | null;
  readonly serverHost: string | null;
  readonly notificationsAvailable: boolean;
  readonly notesAvailable: boolean;
  readonly reconnectNeeded: boolean;
  readonly notificationsEnabled: boolean;
  readonly quickAddEnabled: boolean;
  readonly quickAddEnabledExplicitFalse: boolean;
  readonly quickAddAccelerator: string;
  readonly defaultAccelerator: string;
  readonly recordingHotkeysEnabled: boolean;
  readonly recordingHotkeysEnabledExplicitFalse: boolean;
  readonly recordingBookmarkAccelerator: string;
  readonly recordingNoteAccelerator: string;
  readonly recordingPauseAccelerator: string;
  readonly defaultRecordingBookmarkAccelerator: string;
  readonly defaultRecordingNoteAccelerator: string;
  readonly defaultRecordingPauseAccelerator: string;
  readonly recordingHotkeyError: string | null;
  readonly recordingCaptureActive: boolean;
  readonly platform: SupportedPlatform;
  readonly shortcutError: string | null;
}

const activeDisposersByWindow = new WeakMap<object, () => void>();
const activeDisposersByDocument = new WeakMap<object, () => void>();

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

export function safeReadProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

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
  if (!isRecordObject(state)) return false;
  return sanitizeDisplayText(safeReadProp(state, 'orgSlug'), MAX_ORG_SLUG_CP).length > 0;
}

function snapshotSettingsState(raw: unknown): SettingsStateSnapshot {
  const safeOrgSlug = sanitizeDisplayText(safeReadProp(raw, 'orgSlug'), MAX_ORG_SLUG_CP);
  const safeUserId = sanitizeDisplayText(safeReadProp(raw, 'userId'), MAX_USER_ID_CP);
  const safeServerHost = sanitizeDisplayText(safeReadProp(raw, 'serverHost'), MAX_SERVER_HOST_CP);
  const rawQuickAddEnabled = safeReadProp(raw, 'quickAddEnabled');
  const rawRecordingHotkeysEnabled = safeReadProp(raw, 'recordingHotkeysEnabled');
  const defaultAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'defaultAccelerator'),
    DEFAULT_QUICK_ADD_ACC,
  );
  const quickAddAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'quickAddAccelerator'),
    defaultAccelerator,
  );
  const defaultRecordingBookmarkAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'defaultRecordingBookmarkAccelerator'),
    DEFAULT_REC_BOOKMARK_ACC,
  );
  const recordingBookmarkAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'recordingBookmarkAccelerator'),
    defaultRecordingBookmarkAccelerator,
  );
  const defaultRecordingNoteAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'defaultRecordingNoteAccelerator'),
    DEFAULT_REC_NOTE_ACC,
  );
  const recordingNoteAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'recordingNoteAccelerator'),
    defaultRecordingNoteAccelerator,
  );
  const defaultRecordingPauseAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'defaultRecordingPauseAccelerator'),
    DEFAULT_REC_PAUSE_ACC,
  );
  const recordingPauseAccelerator = sanitizeAcceleratorOrFallback(
    safeReadProp(raw, 'recordingPauseAccelerator'),
    defaultRecordingPauseAccelerator,
  );
  const safeRecordingHotkeyError = sanitizeDisplayText(
    safeReadProp(raw, 'recordingHotkeyError'),
    MAX_ERROR_TEXT_CP,
  );
  const safeShortcutError = sanitizeDisplayText(safeReadProp(raw, 'shortcutError'), MAX_ERROR_TEXT_CP);
  return {
    orgSlug: safeOrgSlug || null,
    userId: safeUserId || null,
    serverHost: safeServerHost || null,
    notificationsAvailable: safeReadProp(raw, 'notificationsAvailable') === true,
    notesAvailable: safeReadProp(raw, 'notesAvailable') === true,
    reconnectNeeded: safeReadProp(raw, 'reconnectNeeded') === true,
    notificationsEnabled: safeReadProp(raw, 'notificationsEnabled') === true,
    quickAddEnabled: rawQuickAddEnabled === true,
    quickAddEnabledExplicitFalse: rawQuickAddEnabled === false,
    quickAddAccelerator,
    defaultAccelerator,
    recordingHotkeysEnabled: rawRecordingHotkeysEnabled === true,
    recordingHotkeysEnabledExplicitFalse: rawRecordingHotkeysEnabled === false,
    recordingBookmarkAccelerator,
    recordingNoteAccelerator,
    recordingPauseAccelerator,
    defaultRecordingBookmarkAccelerator,
    defaultRecordingNoteAccelerator,
    defaultRecordingPauseAccelerator,
    recordingHotkeyError: safeRecordingHotkeyError || null,
    recordingCaptureActive: safeReadProp(raw, 'recordingCaptureActive') === true,
    platform: normalizePlatform(safeReadProp(raw, 'platform')),
    shortcutError: safeShortcutError || null,
  };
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

export function scopeKeyFor(
  state: Pick<SettingsViewState, 'serverHost' | 'orgSlug' | 'userId'> | null | undefined,
): string {
  if (!isRecordObject(state)) return JSON.stringify(['', '']);
  const sanitizedHost = sanitizeDisplayText(safeReadProp(state, 'serverHost'), MAX_SERVER_HOST_CP).toLowerCase();
  const sanitizedSlug = sanitizeDisplayText(safeReadProp(state, 'orgSlug'), MAX_ORG_SLUG_CP);
  const sanitizedUserId = sanitizeDisplayText(safeReadProp(state, 'userId'), MAX_USER_ID_CP);
  if (sanitizedUserId.length > 0) {
    return JSON.stringify([sanitizedHost, sanitizedSlug, sanitizedUserId]);
  }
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
  if (!cleaned || cleaned.endsWith('+')) return '';
  const isMac = normalizePlatform(platform) === 'darwin';
  const parts = cleaned
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return '';
  const lastLower = parts[parts.length - 1]!.toLowerCase();
  if (MODIFIER_TOKENS.has(lastLower)) return '';
  if (parts.length < 2) return lastLower;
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
  let isArray = false;
  try {
    isArray = Array.isArray(fields);
  } catch {
    isArray = false;
  }
  const rawLength = isArray ? safeReadProp(fields, 'length') : 0;
  const fieldCount = typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength > 0 ? Math.floor(rawLength) : 0;
  if (!isArray || fieldCount === 0) return null;

  const normalizedEntries: ShortcutValidationField[] = [];
  for (let i = 0; i < fieldCount; i += 1) {
    let rawEntry: unknown;
    try {
      rawEntry = fields[i];
    } catch {
      continue;
    }
    if (!isRecordObject(rawEntry)) continue;
    const rawId = safeReadProp(rawEntry, 'id');
    if (typeof rawId !== 'string' || rawId.length === 0) continue;
    const value = sanitizeAcceleratorText(safeReadProp(rawEntry, 'value'));
    if (!value) continue;
    const label = sanitizeDisplayText(safeReadProp(rawEntry, 'label'), MAX_ORG_SLUG_CP) || rawId;
    normalizedEntries.push({ id: rawId, label, value });
  }
  if (normalizedEntries.length === 0) return null;

  const reservedIds: string[] = [];
  const reservedSet = new Set<string>();
  for (const entry of normalizedEntries) {
    if (isReservedSingleModifierShortcut(entry.value) && !reservedSet.has(entry.id)) {
      reservedSet.add(entry.id);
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
  if (normalizedEntries.length > 1) {
    const seen = new Map<string, ShortcutValidationField>();
    let firstMessage: string | null = null;
    const invalidIds: string[] = [];
    const invalidSet = new Set<string>();
    for (const entry of normalizedEntries) {
      const sig = acceleratorConflictSignature(entry.value, normalizedPlatform);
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
      const rawValue = safeReadProp(inputEl, 'value');
      const cleanedRaw = sanitizeAcceleratorText(rawValue);
      const selected = cleanedRaw.length > 0 && cleanedRaw === lastDisplayedAcc ? lastCanonicalAcc : cleanedRaw;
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

function disposePriorFor(target: object, map: WeakMap<object, () => void>): void {
  const prev = map.get(target);
  if (typeof prev === 'function') {
    map.delete(target);
    try {
      prev();
    } catch {
      // Ignore teardown errors from prior instance.
    }
  }
}

export function bootSettingsUi(): () => void {
  const noopDispose = (): void => undefined;
  if (typeof window === 'undefined' || !window || typeof window !== 'object') return noopDispose;
  if (typeof document === 'undefined' || !document || typeof document !== 'object') return noopDispose;

  const win = window;
  const doc = document;
  disposePriorFor(win, activeDisposersByWindow);
  disposePriorFor(doc, activeDisposersByDocument);

  const rawBridge = safeReadProp(win, 'ludyDesktopBridge');
  if (!isRecordObject(rawBridge)) return noopDispose;
  const bridge = rawBridge as unknown as SettingsBridge;

  if (typeof safeReadProp(doc, 'getElementById') !== 'function') return noopDispose;
  const getEl = (id: string): HTMLElement | null => {
    try {
      return doc.getElementById(id) ?? null;
    } catch {
      return null;
    }
  };

  const headingEl = getEl('settings-heading') as HTMLHeadingElement | null;
  const accountEl = getEl('settings-account');
  const signedOutBox = getEl('settings-signed-out');
  const reconnectBox = getEl('settings-reconnect-box');
  const reconnectBtn = getEl('settings-reconnect-btn') as HTMLButtonElement | null;
  const form = getEl('settings-form') as HTMLFormElement | null;
  const notifyToggle = getEl('notify-toggle') as HTMLInputElement | null;
  const openWebNotifyBtn = getEl('open-web-notify-btn') as HTMLButtonElement | null;
  const quickAddToggle = getEl('quick-add-toggle') as HTMLInputElement | null;
  const shortcutInput = getEl('quick-add-shortcut') as HTMLInputElement | null;
  const shortcutResetBtn = getEl('shortcut-reset-btn') as HTMLButtonElement | null;
  const shortcutErrorBox = getEl('shortcut-error');
  const recordingHotkeysToggle = getEl('recording-hotkeys-toggle') as HTMLInputElement | null;
  const recordingBookmarkInput = getEl('recording-bookmark-shortcut') as HTMLInputElement | null;
  const recordingBookmarkResetBtn = getEl('recording-bookmark-reset-btn') as HTMLButtonElement | null;
  const recordingNoteInput = getEl('recording-note-shortcut') as HTMLInputElement | null;
  const recordingNoteResetBtn = getEl('recording-note-reset-btn') as HTMLButtonElement | null;
  const recordingPauseInput = getEl('recording-pause-shortcut') as HTMLInputElement | null;
  const recordingPauseResetBtn = getEl('recording-pause-reset-btn') as HTMLButtonElement | null;
  const recordingHotkeysStatusEl = getEl('recording-hotkeys-status');
  const recordingHotkeysErrorBox = getEl('recording-hotkeys-error');
  const hotkeyConflictPreviewBox = getEl('hotkey-conflict-preview');
  const resetAllHotkeysBtn = getEl('hotkeys-reset-all-btn') as HTMLButtonElement | null;
  const errorBox = getEl('settings-error');
  const statusBox = getEl('settings-status');
  const closeBtn = getEl('settings-close') as HTMLButtonElement | null;
  const saveBtn = getEl('settings-save') as HTMLButtonElement | null;

  if (
    !headingEl ||
    !accountEl ||
    !reconnectBox ||
    !reconnectBtn ||
    !form ||
    !notifyToggle ||
    !openWebNotifyBtn ||
    !quickAddToggle ||
    !shortcutInput ||
    !shortcutResetBtn ||
    !shortcutErrorBox ||
    !errorBox ||
    !statusBox ||
    !closeBtn ||
    !saveBtn
  ) {
    return noopDispose;
  }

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

  const getBridgeMethod = <T extends (...args: never[]) => unknown>(name: keyof SettingsBridge): T | null => {
    const fn = safeReadProp(bridge, name);
    return typeof fn === 'function' ? (fn as T) : null;
  };

  const getActiveElement = (): unknown => safeReadProp(doc, 'activeElement') ?? null;

  const isElementHiddenOrDisabled = (el: unknown): boolean => {
    if (!el || typeof el !== 'object') return false;
    if (safeReadProp(el, 'disabled') === true) return true;
    if (safeReadProp(el, 'hidden') === true) return true;
    const classList = safeReadProp(el, 'classList');
    if (classList && typeof classList === 'object') {
      const contains = safeReadProp(classList, 'contains');
      if (typeof contains === 'function') {
        try {
          if ((contains as (token: string) => unknown).call(classList, 'hidden')) return true;
        } catch {
          // Ignore host classList errors.
        }
      }
    }
    if (el === reconnectBtn && reconnectBox.classList.contains('hidden')) return true;
    const containsEl = (container: Element | null, target: unknown): boolean => {
      if (!container) return false;
      const contains = safeReadProp(container, 'contains');
      if (typeof contains !== 'function') return false;
      try {
        return Boolean((contains as (node: unknown) => boolean).call(container, target));
      } catch {
        return false;
      }
    };
    if (reconnectBox.classList.contains('hidden') && (el === reconnectBox || containsEl(reconnectBox, el))) {
      return true;
    }
    if (signedOutBox && signedOutBox.classList.contains('hidden') && (el === signedOutBox || containsEl(signedOutBox, el))) {
      return true;
    }
    const closest = safeReadProp(el, 'closest');
    if (typeof closest === 'function') {
      try {
        if ((closest as (selector: string) => unknown).call(el, '.hidden, [hidden]')) return true;
      } catch {
        // Ignore selector errors.
      }
    }
    return false;
  };

  const focusElementSafely = (el: HTMLElement | null | undefined): boolean => {
    if (!el) return false;
    const focusFn = safeReadProp(el, 'focus');
    if (typeof focusFn !== 'function') return false;
    try {
      (focusFn as () => void).call(el);
      return true;
    } catch {
      return false;
    }
  };

  const rescueFocus = (): void => {
    if (!closeBtn.disabled && !isElementHiddenOrDisabled(closeBtn) && focusElementSafely(closeBtn)) {
      return;
    }
    focusElementSafely(headingEl);
  };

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
    reconnectBtn.disabled = !signedIn || busy || reconnectBox.classList.contains('hidden');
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
    snap: SettingsStateSnapshot,
    options: { preserveEdits?: boolean; saveError?: string | undefined } = {},
  ) => {
    const activeBeforeRender = getActiveElement();
    const wasSignedIn = signedIn;
    const safeOrgSlug = snap.orgSlug ?? '';
    const safeServerHost = snap.serverHost ?? '';
    const safeRecordingHotkeyError = snap.recordingHotkeyError ?? '';
    const safeShortcutError = snap.shortcutError ?? '';
    const safeSaveError = sanitizeDisplayText(options.saveError, MAX_ERROR_TEXT_CP);
    const nextPlatform = snap.platform;
    const platformChanged = lastPlatform !== null && lastPlatform !== nextPlatform;
    lastPlatform = nextPlatform;

    const nextScopeKey = scopeKeyFor(snap);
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
    lastServerRecordingHotkeysEnabled = snap.recordingHotkeysEnabled;
    currentPlatform = nextPlatform;
    signedIn = isSignedIn;
    notificationsAvailable = snap.notificationsAvailable;
    notesAvailable = snap.notesAvailable;
    const osName = nextPlatform === 'darwin' ? 'macOS' : nextPlatform === 'linux' ? 'Linux' : 'Windows';
    if (isSignedIn) {
      const parts = [`Tổ chức: ${safeOrgSlug}`, `Hệ điều hành: ${osName}`];
      if (safeServerHost) parts.push(`Máy chủ: ${safeServerHost}`);
      accountEl.textContent = parts.join(' · ');
      signedOutBox?.classList.add('hidden');
      if (snap.reconnectNeeded) reconnectBox.classList.remove('hidden');
      else reconnectBox.classList.add('hidden');
    } else {
      accountEl.textContent = safeServerHost ? `Chưa đăng nhập vào Ludy · Máy chủ: ${safeServerHost}` : 'Chưa đăng nhập vào Ludy';
      signedOutBox?.classList.remove('hidden');
      reconnectBox.classList.add('hidden');
    }

    if (!preserveEdits) {
      notifyToggle.checked = snap.notificationsEnabled;
      quickAddToggle.checked = snap.quickAddEnabled;
      if (recordingHotkeysToggle) {
        recordingHotkeysToggle.checked = snap.recordingHotkeysEnabled;
      }
    } else {
      if (safeShortcutError && snap.quickAddEnabledExplicitFalse) {
        quickAddToggle.checked = false;
      }
      if (
        recordingHotkeysToggle &&
        safeRecordingHotkeyError &&
        snap.recordingHotkeysEnabledExplicitFalse &&
        (prevServerRecordingHotkeysEnabled || (safeSaveError.length > 0 && safeSaveError === safeRecordingHotkeyError))
      ) {
        recordingHotkeysToggle.checked = false;
      }
    }

    const fieldDisabled = !signedIn || busy;
    quickAddField.sync(snap.quickAddAccelerator, snap.defaultAccelerator, currentPlatform, fieldDisabled, preserveEdits);
    recordingBookmarkField.sync(
      snap.recordingBookmarkAccelerator,
      snap.defaultRecordingBookmarkAccelerator,
      currentPlatform,
      fieldDisabled,
      preserveEdits,
    );
    recordingNoteField.sync(
      snap.recordingNoteAccelerator,
      snap.defaultRecordingNoteAccelerator,
      currentPlatform,
      fieldDisabled,
      preserveEdits,
    );
    recordingPauseField.sync(
      snap.recordingPauseAccelerator,
      snap.defaultRecordingPauseAccelerator,
      currentPlatform,
      fieldDisabled,
      preserveEdits,
    );

    if (recordingHotkeysStatusEl) {
      if (isSignedIn && snap.recordingHotkeysEnabled) {
        recordingHotkeysStatusEl.textContent =
          snap.recordingCaptureActive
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

    const activeAfterRender = getActiveElement();
    if (
      (wasSignedIn && !isSignedIn) ||
      isElementHiddenOrDisabled(activeBeforeRender) ||
      isElementHiddenOrDisabled(activeAfterRender)
    ) {
      rescueFocus();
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
    const fn = getBridgeMethod<SettingsBridge['settingsOpenWebNotifications']>('settingsOpenWebNotifications');
    if (!fn) return;
    runBridgeAction('open-web-notify', () => fn.call(bridge));
  };
  const onReconnectClick = () => {
    if (disposed || !signedIn || busy || reconnectBox.classList.contains('hidden')) return;
    const fn = getBridgeMethod<SettingsBridge['settingsReconnect']>('settingsReconnect');
    if (!fn) return;
    runBridgeAction('reconnect', () => fn.call(bridge));
  };
  const triggerClose = () => {
    const fn = getBridgeMethod<SettingsBridge['settingsClose']>('settingsClose');
    if (!fn) return;
    runBridgeAction('close', () => fn.call(bridge));
  };
  const onCloseClick = () => {
    if (disposed) return;
    triggerClose();
  };
  openWebNotifyBtn.addEventListener('click', onOpenWebNotifyClick);
  reconnectBtn.addEventListener('click', onReconnectClick);
  closeBtn.addEventListener('click', onCloseClick);

  const onWindowKeydown = (event: KeyboardEvent) => {
    if (!event || disposed || isImeComposing(event) || event.repeat || busy) return;
    if (event.key === 'Escape') {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      triggerClose();
    }
  };
  win.addEventListener?.('keydown', onWindowKeydown);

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

    const saveFn = getBridgeMethod<SettingsBridge['settingsSave']>('settingsSave');
    if (!saveFn) {
      setError('Không lưu được cài đặt. Hãy thử lại.');
      return;
    }

    const reqScope = activeScopeKey;
    const reqSeq = ++saveSeq;
    busy = true;
    syncControlDisabledState();
    try {
      const res = await saveFn.call(bridge, {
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
      if (!isRecordObject(res)) {
        setError('Không lưu được cài đặt. Hãy thử lại.');
        return;
      }
      const resOk = safeReadProp(res, 'ok') === true;
      const resError = safeReadProp(res, 'error');
      const rawResState = safeReadProp(res, 'state');
      const validResState = isRecordObject(rawResState) ? snapshotSettingsState(rawResState) : null;
      if (disposed || reqScope !== activeScopeKey || reqSeq !== saveSeq) return;
      if (!resOk) {
        const safeResError = sanitizeDisplayText(resError, MAX_ERROR_TEXT_CP);
        busy = false;
        if (validResState) {
          const resScope = scopeKeyFor(validResState);
          renderState(validResState, { preserveEdits: dirty, saveError: safeResError || undefined });
          if (resScope !== reqScope || !hasSignedInOrg(validResState)) {
            return;
          }
        } else {
          syncControlDisabledState();
        }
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
      busy = false;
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
      focusElementSafely(notifyToggle);
    } else if (!reconnectBox.classList.contains('hidden') && !reconnectBtn.disabled) {
      focusElementSafely(reconnectBtn);
    } else if (!signedIn) {
      rescueFocus();
    } else {
      focusElementSafely(headingEl);
    }
  };

  let unsubscribeState: (() => void) | null = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (activeDisposersByWindow.get(win) === dispose) {
      activeDisposersByWindow.delete(win);
    }
    if (activeDisposersByDocument.get(doc) === dispose) {
      activeDisposersByDocument.delete(doc);
    }
    inFlightActions.clear();
    const unsub = unsubscribeState;
    unsubscribeState = null;
    if (typeof unsub === 'function') {
      try {
        unsub();
      } catch {
        // Ignore teardown errors from preload bridge.
      }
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
    win.removeEventListener?.('keydown', onWindowKeydown);
    win.removeEventListener?.('pagehide', dispose);
    win.removeEventListener?.('beforeunload', dispose);
  };
  activeDisposersByWindow.set(win, dispose);
  activeDisposersByDocument.set(doc, dispose);
  win.addEventListener?.('pagehide', dispose);
  win.addEventListener?.('beforeunload', dispose);

  const onSettingsStateFn = getBridgeMethod<SettingsBridge['onSettingsState']>('onSettingsState');
  if (onSettingsStateFn) {
    try {
      const maybeUnsub = onSettingsStateFn.call(bridge, (state) => {
        if (disposed || !isRecordObject(state)) return;
        const snap = snapshotSettingsState(state);
        if (disposed) return;
        receivedPushedState = true;
        renderState(snap, { preserveEdits: dirty || busy });
        applyInitialFocus();
      });
      if (typeof maybeUnsub === 'function') {
        if (disposed) {
          try {
            maybeUnsub();
          } catch {
            // Ignore teardown errors from preload bridge.
          }
        } else {
          unsubscribeState = maybeUnsub;
        }
      }
    } catch {
      unsubscribeState = null;
    }
  }

  void Promise.resolve()
    .then(() => {
      if (disposed) return null;
      const initFn = getBridgeMethod<SettingsBridge['settingsInit']>('settingsInit');
      if (!initFn) {
        throw new Error('MISSING_SETTINGS_INIT');
      }
      return initFn.call(bridge);
    })
    .then((state) => {
      if (disposed) return;
      if (receivedPushedState) {
        applyInitialFocus();
        return;
      }
      if (!isRecordObject(state)) {
        throw new Error('EMPTY_SETTINGS_STATE');
      }
      const snap = snapshotSettingsState(state);
      if (disposed || receivedPushedState) return;
      dirty = false;
      renderState(snap, { preserveEdits: false });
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
        rescueFocus();
      }
    });

  return dispose;
}

if (typeof document !== 'undefined') {
  bootSettingsUi();
}
