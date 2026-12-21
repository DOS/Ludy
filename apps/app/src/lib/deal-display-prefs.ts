// SPDX-License-Identifier: AGPL-3.0-only
// Per-org Deals board display preferences (#11028): Kanban card field visibility toggles and per-column Calculate metric,
// persisted in localStorage per org slug with useSyncExternalStore and graceful fallback when storage is unavailable.
import { useCallback, useMemo, useSyncExternalStore } from 'react';

export const DEAL_CARD_FIELD_KEYS = [
  'party',
  'amount',
  'closeDate',
  'owner',
  'nextStep',
  'hygiene',
] as const;

export type DealCardField = (typeof DEAL_CARD_FIELD_KEYS)[number];

export const DEAL_COLUMN_CALC_MODES = ['total', 'weighted', 'count', 'average'] as const;

export type DealColumnCalcMode = (typeof DEAL_COLUMN_CALC_MODES)[number];

export interface DealDisplayPrefs {
  cardFields: Record<DealCardField, boolean>;
  columnCalc: DealColumnCalcMode;
}

export const DEFAULT_DEAL_DISPLAY_PREFS: DealDisplayPrefs = {
  cardFields: {
    party: true,
    amount: true,
    closeDate: true,
    owner: true,
    nextStep: true,
    hygiene: true,
  },
  columnCalc: 'total',
};

export const DEAL_DISPLAY_PREFS_STORAGE_KEY_PREFIX = 'ludy:crm:deals:display-prefs:';
const DISPLAY_PREFS_EVENT = 'ludy:deals-display-prefs';

const CALC_MODE_SET: ReadonlySet<string> = new Set(DEAL_COLUMN_CALC_MODES);

const prefsCache = new Map<string, { raw: string | null; value: DealDisplayPrefs; writeFailed?: boolean; storage?: Storage | undefined }>();

function normalizeSlug(slug: string | undefined): string {
  return typeof slug === 'string' ? slug.trim().toLowerCase() : '';
}

export function dealDisplayPrefsStorageKey(slug: string | undefined): string {
  const safe = normalizeSlug(slug);
  return safe ? `${DEAL_DISPLAY_PREFS_STORAGE_KEY_PREFIX}${safe}` : '';
}

function safeLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function emitDisplayPrefsEvent(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(DISPLAY_PREFS_EVENT));
}

export function parseDealDisplayPrefs(raw: string | null): DealDisplayPrefs {
  if (!raw) return DEFAULT_DEAL_DISPLAY_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_DEAL_DISPLAY_PREFS;
    const rawFields =
      parsed.cardFields && typeof parsed.cardFields === 'object'
        ? (parsed.cardFields as Partial<Record<DealCardField, unknown>>)
        : {};
    const columnCalc: DealColumnCalcMode =
      typeof parsed.columnCalc === 'string' && CALC_MODE_SET.has(parsed.columnCalc)
        ? (parsed.columnCalc as DealColumnCalcMode)
        : DEFAULT_DEAL_DISPLAY_PREFS.columnCalc;
    return {
      cardFields: {
        party: typeof rawFields.party === 'boolean' ? rawFields.party : true,
        amount: typeof rawFields.amount === 'boolean' ? rawFields.amount : true,
        closeDate: typeof rawFields.closeDate === 'boolean' ? rawFields.closeDate : true,
        owner: typeof rawFields.owner === 'boolean' ? rawFields.owner : true,
        nextStep: typeof rawFields.nextStep === 'boolean' ? rawFields.nextStep : true,
        hygiene: typeof rawFields.hygiene === 'boolean' ? rawFields.hygiene : true,
      },
      columnCalc,
    };
  } catch {
    return DEFAULT_DEAL_DISPLAY_PREFS;
  }
}

export function getDealDisplayPrefs(slug: string | undefined): DealDisplayPrefs {
  const safe = normalizeSlug(slug);
  if (typeof window === 'undefined' || !safe) return DEFAULT_DEAL_DISPLAY_PREFS;
  const storage = safeLocalStorage();
  const cached = prefsCache.get(safe);
  if (cached?.writeFailed && cached.storage === storage) return cached.value;
  if (!storage || typeof storage.getItem !== 'function') {
    return cached && cached.storage === storage ? cached.value : DEFAULT_DEAL_DISPLAY_PREFS;
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(dealDisplayPrefsStorageKey(safe));
  } catch {
    return cached && cached.storage === storage ? cached.value : DEFAULT_DEAL_DISPLAY_PREFS;
  }
  if (cached && cached.storage === storage && cached.raw === raw) return cached.value;
  const parsed = parseDealDisplayPrefs(raw);
  prefsCache.set(safe, { raw, value: parsed, storage });
  return parsed;
}

export function setDealDisplayPrefs(slug: string | undefined, next: DealDisplayPrefs): void {
  const safe = normalizeSlug(slug);
  if (typeof window === 'undefined' || !safe) return;
  const serialized = JSON.stringify(next);
  const storage = safeLocalStorage();
  let writeFailed = false;
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(dealDisplayPrefsStorageKey(safe), serialized);
    } else {
      writeFailed = true;
    }
  } catch {
    // Private browsing or storage quota disabled: keep in-memory fallback active.
    writeFailed = true;
  }
  prefsCache.set(safe, { raw: serialized, value: next, writeFailed, storage });
  emitDisplayPrefsEvent();
}

export function resetDealDisplayPrefs(slug: string | undefined): void {
  const safe = normalizeSlug(slug);
  if (typeof window === 'undefined' || !safe) return;
  const storage = safeLocalStorage();
  let writeFailed = false;
  try {
    if (storage && typeof storage.removeItem === 'function') {
      storage.removeItem(dealDisplayPrefsStorageKey(safe));
    } else {
      writeFailed = true;
    }
  } catch {
    // Private browsing or storage unavailable: keep in-memory default without reading stale storage.
    writeFailed = true;
  }
  prefsCache.set(safe, { raw: null, value: DEFAULT_DEAL_DISPLAY_PREFS, writeFailed, storage });
  emitDisplayPrefsEvent();
}

export function isDefaultDealDisplayPrefs(prefs: DealDisplayPrefs): boolean {
  if (prefs.columnCalc !== DEFAULT_DEAL_DISPLAY_PREFS.columnCalc) return false;
  return DEAL_CARD_FIELD_KEYS.every((field) => prefs.cardFields[field]);
}

export function countVisibleDealCardFields(cardFields: Readonly<Record<DealCardField, boolean>>): number {
  return DEAL_CARD_FIELD_KEYS.reduce((count, field) => count + (cardFields[field] ? 1 : 0), 0);
}

export interface DealDisplayPrefsActions {
  toggleCardField: (field: DealCardField) => void;
  setCardField: (field: DealCardField, visible: boolean) => void;
  setColumnCalc: (mode: DealColumnCalcMode) => void;
  resetCardFields: () => void;
  reset: () => void;
}

export function useDealDisplayPrefs(slug: string | undefined): readonly [DealDisplayPrefs, DealDisplayPrefsActions] {
  const safe = normalizeSlug(slug);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || !safe) {
        return () => {};
      }
      const key = dealDisplayPrefsStorageKey(safe);
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) {
          onStoreChange();
        }
      };
      window.addEventListener(DISPLAY_PREFS_EVENT, onStoreChange);
      window.addEventListener('storage', onStorage);
      return () => {
        if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
        window.removeEventListener(DISPLAY_PREFS_EVENT, onStoreChange);
        window.removeEventListener('storage', onStorage);
      };
    },
    [safe],
  );

  const getSnapshot = useCallback(
    () => (safe ? getDealDisplayPrefs(safe) : DEFAULT_DEAL_DISPLAY_PREFS),
    [safe],
  );

  const prefs = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_DEAL_DISPLAY_PREFS);

  const toggleCardField = useCallback(
    (field: DealCardField) => {
      if (!safe) return;
      const current = getDealDisplayPrefs(safe);
      setDealDisplayPrefs(safe, {
        ...current,
        cardFields: {
          ...current.cardFields,
          [field]: !current.cardFields[field],
        },
      });
    },
    [safe],
  );

  const setCardField = useCallback(
    (field: DealCardField, visible: boolean) => {
      if (!safe) return;
      const current = getDealDisplayPrefs(safe);
      if (current.cardFields[field] === visible) return;
      setDealDisplayPrefs(safe, {
        ...current,
        cardFields: {
          ...current.cardFields,
          [field]: visible,
        },
      });
    },
    [safe],
  );

  const setColumnCalc = useCallback(
    (mode: DealColumnCalcMode) => {
      if (!safe) return;
      const current = getDealDisplayPrefs(safe);
      if (current.columnCalc === mode) return;
      setDealDisplayPrefs(safe, { ...current, columnCalc: mode });
    },
    [safe],
  );

  const resetCardFields = useCallback(() => {
    if (!safe) return;
    const current = getDealDisplayPrefs(safe);
    setDealDisplayPrefs(safe, {
      ...current,
      cardFields: { ...DEFAULT_DEAL_DISPLAY_PREFS.cardFields },
    });
  }, [safe]);

  const reset = useCallback(() => {
    if (!safe) return;
    resetDealDisplayPrefs(safe);
  }, [safe]);

  const actions = useMemo<DealDisplayPrefsActions>(
    () => ({ toggleCardField, setCardField, setColumnCalc, resetCardFields, reset }),
    [toggleCardField, setCardField, setColumnCalc, resetCardFields, reset],
  );

  return [prefs, actions] as const;
}
