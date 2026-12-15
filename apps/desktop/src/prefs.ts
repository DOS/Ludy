// SPDX-License-Identifier: AGPL-3.0-only
// Per-person desktop preferences (notifications + Quick Add global hotkey, #4886, ADR-0059).
// Both switches default to OFF per person. Pure Node/TS with injected FileIO for Electron-free unit testing.
import {
  DEFAULT_SUMMARY_TEMPLATE,
  isBuiltInSummaryTemplate,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
} from './capture/consent.ts';
import type { FileIO } from './token-store.ts';

export const DEFAULT_QUICK_ADD_ACCELERATOR = 'CommandOrControl+Shift+L';

export interface DesktopPrefs {
  notificationsEnabled: boolean;
  quickAddEnabled: boolean;
  quickAddAccelerator: string;
  summaryTemplate?: BuiltInSummaryTemplate;
}

export const DEFAULT_DESKTOP_PREFS: Readonly<DesktopPrefs> = Object.freeze({
  notificationsEnabled: false,
  quickAddEnabled: false,
  quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
});

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  command: 'Command',
  cmd: 'Command',
  control: 'Control',
  ctrl: 'Control',
  alt: 'Alt',
  option: 'Alt',
  altgr: 'AltGr',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
};

const SPECIAL_KEYS: Readonly<Record<string, string>> = {
  space: 'Space',
  tab: 'Tab',
  enter: 'Return',
  return: 'Return',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  plus: 'Plus',
  minus: '-',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  bracketleft: '[',
  bracketright: ']',
};

const SINGLE_KEY = /^[A-Za-z0-9]$/;
const FUNCTION_KEY = /^F([1-9]|1[0-9]|2[0-4])$/i;
const PUNCTUATION_KEY = /^[.,/\\;\-'[\]]$/;

export type AcceleratorCheck = { ok: true; accelerator: string } | { ok: false; reason: string };

/** Validates and normalizes an Electron globalShortcut accelerator string for Windows and macOS. */
export function validateAccelerator(raw: string): AcceleratorCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'Phím tắt phải là chuỗi ký tự' };
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return { ok: false, reason: 'Phím tắt phải dài từ 1 đến 64 ký tự' };
  }
  const tokens = trimmed.split('+').map((part) => part.trim()).filter((part) => part.length > 0);
  if (tokens.length < 2) {
    return { ok: false, reason: 'Phím tắt phải có ít nhất một phím bổ trợ (Ctrl/Cmd, Alt hoặc Shift) và một phím chính' };
  }

  const modifiers: string[] = [];
  const seenModifiers = new Set<string>();
  let mainKey: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (Object.hasOwn(MODIFIER_ALIASES, lower)) {
      const mod = MODIFIER_ALIASES[lower]!;
      if (!seenModifiers.has(mod)) {
        seenModifiers.add(mod);
        modifiers.push(mod);
      }
      continue;
    }
    if (mainKey !== null) {
      return { ok: false, reason: 'Phím tắt chỉ được chọn một phím chính' };
    }
    if (SINGLE_KEY.test(token)) {
      mainKey = token.toUpperCase();
    } else if (FUNCTION_KEY.test(token)) {
      mainKey = token.toUpperCase();
    } else if (Object.hasOwn(SPECIAL_KEYS, lower)) {
      mainKey = SPECIAL_KEYS[lower]!;
    } else if (PUNCTUATION_KEY.test(token)) {
      mainKey = token;
    } else {
      return { ok: false, reason: `Phím "${token}" không được hỗ trợ cho phím tắt toàn cục` };
    }
  }

  if (modifiers.length === 0 || mainKey === null) {
    return { ok: false, reason: 'Phím tắt phải có ít nhất một phím bổ trợ và một phím chính' };
  }
  return { ok: true, accelerator: `${modifiers.join('+')}+${mainKey}` };
}

/** Formats an accelerator string into a human-friendly label for Windows or macOS UI. */
export function formatAcceleratorLabel(accelerator: string, platform: NodeJS.Platform = process.platform): string {
  const isMac = platform === 'darwin';
  return accelerator
    .split('+')
    .map((part) => {
      if (part === 'CommandOrControl') return isMac ? 'Cmd' : 'Ctrl';
      if (part === 'Command') return 'Cmd';
      if (part === 'Control') return 'Ctrl';
      if (part === 'Alt') return isMac ? 'Option' : 'Alt';
      return part;
    })
    .join('+');
}

export function prefsKeyFor(identity: { ludyUrl: string; orgId?: string | null; userId?: string | null }): string {
  const orgPart = identity.orgId && identity.orgId.length > 0 ? identity.orgId : 'org';
  const userPart = identity.userId && identity.userId.length > 0 ? identity.userId : 'org';
  return `${identity.ludyUrl}|${orgPart}|${userPart}`;
}

function applySummaryTemplatePref(prefs: DesktopPrefs, template: BuiltInSummaryTemplate): DesktopPrefs {
  const next: DesktopPrefs = {
    notificationsEnabled: prefs.notificationsEnabled,
    quickAddEnabled: prefs.quickAddEnabled,
    quickAddAccelerator: prefs.quickAddAccelerator,
  };
  if (template !== DEFAULT_SUMMARY_TEMPLATE) {
    next.summaryTemplate = template;
  }
  return next;
}

function sanitizePrefs(raw: unknown): DesktopPrefs {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_DESKTOP_PREFS };
  }
  const rec = raw as Record<string, unknown>;
  const checkedAcc = typeof rec.quickAddAccelerator === 'string' ? validateAccelerator(rec.quickAddAccelerator) : null;
  const summaryTemplate = isBuiltInSummaryTemplate(rec.summaryTemplate) ? rec.summaryTemplate : DEFAULT_SUMMARY_TEMPLATE;
  return applySummaryTemplatePref(
    {
      notificationsEnabled: rec.notificationsEnabled === true,
      quickAddEnabled: rec.quickAddEnabled === true,
      quickAddAccelerator: checkedAcc?.ok ? checkedAcc.accelerator : DEFAULT_QUICK_ADD_ACCELERATOR,
    },
    summaryTemplate,
  );
}

export interface PrefsStore {
  get(key: string): Promise<DesktopPrefs>;
  set(key: string, next: DesktopPrefs): Promise<DesktopPrefs>;
}

const PREFS_VERSION = 1;

/** Persists per-person desktop preferences in `prefs.json`, defaulting everything OFF for each new person. */
export function createPrefsStore(options: { file: string; io: FileIO }): PrefsStore {
  const { file, io } = options;
  let cache: Record<string, DesktopPrefs> | null = null;
  let loadPromise: Promise<Record<string, DesktopPrefs>> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const emptyMap = (): Record<string, DesktopPrefs> => Object.create(null) as Record<string, DesktopPrefs>;

  function loadAll(): Promise<Record<string, DesktopPrefs>> {
    if (cache !== null) return Promise.resolve(cache);
    if (loadPromise !== null) return loadPromise;
    const pending = (async (): Promise<Record<string, DesktopPrefs>> => {
      try {
        const rawBytes = await io.read(file).catch(() => null);
        if (rawBytes === null) {
          cache = emptyMap();
          return cache;
        }
        try {
          const parsed = JSON.parse(Buffer.from(rawBytes).toString('utf8')) as { v?: unknown; profiles?: unknown };
          if (parsed.v !== PREFS_VERSION || parsed.profiles === null || typeof parsed.profiles !== 'object' || Array.isArray(parsed.profiles)) {
            cache = emptyMap();
            return cache;
          }
          const next = emptyMap();
          for (const [k, v] of Object.entries(parsed.profiles as Record<string, unknown>)) {
            if (k.length > 0 && k.length <= 512) next[k] = sanitizePrefs(v);
          }
          cache = next;
          return cache;
        } catch {
          cache = emptyMap();
          return cache;
        }
      } finally {
        loadPromise = null;
      }
    })();
    loadPromise = pending;
    return pending;
  }

  return {
    async get(key) {
      const all = await loadAll();
      const hit = Object.hasOwn(all, key) ? all[key] : undefined;
      return hit ? { ...hit } : { ...DEFAULT_DESKTOP_PREFS };
    },
    async set(key, next) {
      const clean = sanitizePrefs(next);
      const runWrite = async (): Promise<void> => {
        const all = await loadAll();
        const candidate = emptyMap();
        for (const [k, v] of Object.entries(all)) {
          candidate[k] = v;
        }
        candidate[key] = clean;
        const encoded = Buffer.from(`${JSON.stringify({ v: PREFS_VERSION, profiles: candidate }, null, 2)}\n`, 'utf8');
        await io.write(file, encoded);
        all[key] = clean;
      };
      const pending = writeChain.then(runWrite, runWrite);
      writeChain = pending.catch(() => undefined);
      await pending;
      return { ...clean };
    },
  };
}

export interface DesktopPrefsIdentity {
  readonly ludyUrl: string;
  readonly orgId?: string | null | undefined;
  readonly orgSlug?: string | null | undefined;
  readonly userId?: string | null | undefined;
}

export interface DesktopPrefsSessionInfo extends DesktopPrefsIdentity {
  readonly notesEnabled: boolean;
}

export type SettingsSaveResult<TState> =
  | { ok: true; state: TState }
  | { ok: false; error: string; state?: TState; stale?: true };

export interface DesktopPrefsController<TState> {
  activeKey(): string | null;
  current(): DesktopPrefs;
  syncSession(session: DesktopPrefsSessionInfo | null): Promise<void>;
  saveSettings(patch: unknown, session: DesktopPrefsSessionInfo | null): Promise<SettingsSaveResult<TState>>;
  getSummaryTemplate(session: DesktopPrefsIdentity | null): Promise<BuiltInSummaryTemplate>;
  saveSummaryTemplate(template: unknown, session: DesktopPrefsIdentity | null): Promise<BuiltInSummaryTemplate>;
}

export interface DesktopPrefsControllerDeps<TState> {
  store: PrefsStore;
  applyCapabilities: () => { shortcutError: string | null };
  buildState: () => TState;
  onSignedOut?: () => void;
}

/**
 * Coordinates per-session desktop prefs loading and settings saves with sequence and key guards so a
 * concurrent sign-out, account switch, or overlapping save never mutates a newer session's state.
 */
export function createDesktopPrefsController<TState>(deps: DesktopPrefsControllerDeps<TState>): DesktopPrefsController<TState> {
  let activePrefsKey: string | null = null;
  let currentPrefs: DesktopPrefs = { ...DEFAULT_DESKTOP_PREFS };
  let lastPersistedPrefs: DesktopPrefs = { ...DEFAULT_DESKTOP_PREFS };
  let prefsLoadSeq = 0;
  let lastPersistedSeq = 0;
  let sessionSeq = 0;
  let templateSaveSeq = 0;
  let activeSyncPromise: Promise<void> | null = null;

  const keyForSession = (session: DesktopPrefsIdentity): string =>
    prefsKeyFor({
      ludyUrl: session.ludyUrl,
      orgId: session.orgId ?? session.orgSlug ?? null,
      userId: session.userId ?? null,
    });

  return {
    activeKey() {
      return activePrefsKey;
    },
    current() {
      return { ...currentPrefs };
    },
    async syncSession(session) {
      const nextKey = session ? keyForSession(session) : null;
      if (nextKey === activePrefsKey) {
        deps.applyCapabilities();
        if (activeSyncPromise) await activeSyncPromise.catch(() => undefined);
        return;
      }
      sessionSeq += 1;
      activePrefsKey = nextKey;
      currentPrefs = { ...DEFAULT_DESKTOP_PREFS };
      lastPersistedPrefs = { ...DEFAULT_DESKTOP_PREFS };
      activeSyncPromise = null;
      if (nextKey === null) {
        prefsLoadSeq += 1;
        lastPersistedSeq = prefsLoadSeq;
        deps.onSignedOut?.();
        deps.applyCapabilities();
        return;
      }
      const seq = ++prefsLoadSeq;
      const syncGen = sessionSeq;
      lastPersistedSeq = seq;
      deps.applyCapabilities();
      const loadRun = (async (): Promise<void> => {
        let loaded: DesktopPrefs;
        try {
          loaded = await deps.store.get(nextKey);
        } catch {
          return;
        }
        if (seq !== prefsLoadSeq || syncGen !== sessionSeq || activePrefsKey !== nextKey) return;
        currentPrefs = { ...loaded };
        lastPersistedPrefs = { ...loaded };
        lastPersistedSeq = seq;
        deps.applyCapabilities();
      })();
      const tracked = loadRun.finally(() => {
        if (activeSyncPromise === tracked) activeSyncPromise = null;
      });
      activeSyncPromise = tracked;
      await tracked;
    },
    async saveSettings(patch, session) {
      if (
        patch === null ||
        typeof patch !== 'object' ||
        Array.isArray(patch) ||
        typeof (patch as { notificationsEnabled?: unknown }).notificationsEnabled !== 'boolean' ||
        typeof (patch as { quickAddEnabled?: unknown }).quickAddEnabled !== 'boolean' ||
        typeof (patch as { quickAddAccelerator?: unknown }).quickAddAccelerator !== 'string'
      ) {
        return { ok: false, error: 'Dữ liệu cài đặt không hợp lệ.', state: deps.buildState() };
      }
      const typedPatch = patch as { notificationsEnabled: boolean; quickAddEnabled: boolean; quickAddAccelerator: string };
      if (!session || activePrefsKey === null) {
        return { ok: false, error: 'Bạn chưa đăng nhập vào Ludy.', state: deps.buildState() };
      }
      if (keyForSession(session) !== activePrefsKey) {
        return { ok: false, stale: true, error: 'Phiên đăng nhập đã thay đổi trong lúc lưu cài đặt.' };
      }
      const accCheck = validateAccelerator(typedPatch.quickAddAccelerator);
      if (!accCheck.ok) {
        return { ok: false, error: accCheck.reason, state: deps.buildState() };
      }
      const nextPrefs = applySummaryTemplatePref(
        {
          notificationsEnabled: typedPatch.notificationsEnabled,
          quickAddEnabled: typedPatch.quickAddEnabled,
          quickAddAccelerator: accCheck.accelerator,
        },
        normalizeSummaryTemplate(currentPrefs.summaryTemplate),
      );
      const saveSeq = ++prefsLoadSeq;
      const savedKey = activePrefsKey;
      currentPrefs = nextPrefs;
      const { shortcutError } = deps.applyCapabilities();
      const regError = nextPrefs.quickAddEnabled && session.notesEnabled && shortcutError !== null ? shortcutError : null;
      const toPersist: DesktopPrefs = regError !== null ? { ...nextPrefs, quickAddEnabled: false } : nextPrefs;
      let persisted: DesktopPrefs;
      try {
        persisted = await deps.store.set(savedKey, toPersist);
      } catch {
        if (saveSeq !== prefsLoadSeq || activePrefsKey !== savedKey) {
          return { ok: false, stale: true, error: 'Phiên đăng nhập đã thay đổi trong lúc lưu cài đặt.' };
        }
        currentPrefs = { ...lastPersistedPrefs };
        deps.applyCapabilities();
        return { ok: false, error: 'Không lưu được cài đặt.', state: deps.buildState() };
      }
      if (activePrefsKey === savedKey && saveSeq > lastPersistedSeq) {
        lastPersistedPrefs = { ...persisted };
        lastPersistedSeq = saveSeq;
      }
      if (saveSeq !== prefsLoadSeq || activePrefsKey !== savedKey) {
        return { ok: false, stale: true, error: 'Phiên đăng nhập đã thay đổi trong lúc lưu cài đặt.' };
      }
      currentPrefs = { ...persisted };
      deps.applyCapabilities();
      if (regError !== null) {
        return { ok: false, error: regError, state: deps.buildState() };
      }
      return { ok: true, state: deps.buildState() };
    },
    async getSummaryTemplate(session) {
      if (!session) return DEFAULT_SUMMARY_TEMPLATE;
      const targetKey = keyForSession(session);
      if (targetKey === activePrefsKey) {
        if (activeSyncPromise) await activeSyncPromise.catch(() => undefined);
        if (targetKey === activePrefsKey) {
          return normalizeSummaryTemplate(currentPrefs.summaryTemplate);
        }
      }
      try {
        const loaded = await deps.store.get(targetKey);
        return normalizeSummaryTemplate(loaded.summaryTemplate);
      } catch {
        return DEFAULT_SUMMARY_TEMPLATE;
      }
    },
    async saveSummaryTemplate(rawTemplate, session) {
      const clean = normalizeSummaryTemplate(rawTemplate);
      if (!session) return clean;
      const savedKey = keyForSession(session);
      if (activePrefsKey === savedKey && activeSyncPromise) {
        await activeSyncPromise.catch(() => undefined);
      }
      if (activePrefsKey !== savedKey) {
        try {
          const existing = await deps.store.get(savedKey);
          await deps.store.set(savedKey, applySummaryTemplatePref(existing, clean));
        } catch {
          // Best-effort persistence when session switched before save ran.
        }
        return clean;
      }
      const tSeq = ++templateSaveSeq;
      const sSeq = sessionSeq;
      const toPersist = applySummaryTemplatePref(currentPrefs, clean);
      currentPrefs = toPersist;
      try {
        const persisted = await deps.store.set(savedKey, toPersist);
        const persistedTemplate = normalizeSummaryTemplate(persisted.summaryTemplate);
        if (activePrefsKey === savedKey && sSeq === sessionSeq) {
          lastPersistedPrefs = applySummaryTemplatePref(lastPersistedPrefs, persistedTemplate);
          if (tSeq === templateSaveSeq) {
            currentPrefs = applySummaryTemplatePref(currentPrefs, persistedTemplate);
          }
        }
        return persistedTemplate;
      } catch {
        if (activePrefsKey === savedKey && sSeq === sessionSeq && tSeq === templateSaveSeq) {
          currentPrefs = applySummaryTemplatePref(currentPrefs, normalizeSummaryTemplate(lastPersistedPrefs.summaryTemplate));
        }
        return clean;
      }
    },
  };
}
