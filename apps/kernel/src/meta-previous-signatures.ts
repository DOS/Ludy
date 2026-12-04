// SPDX-License-Identifier: AGPL-3.0-only
// Shared parser and precedence/expiry evaluator for Meta *_PREVIOUS signature verification cutover (#5969, #6020).

export const META_PREVIOUS_APP_KEYS = ['pages', 'instagram', 'threads', 'whatsapp', 'ads', 'adsWrite'] as const;
export type MetaPreviousAppKey = (typeof META_PREVIOUS_APP_KEYS)[number];

export type MetaPreviousUntilInput = string | number | Date | undefined;

export interface MetaPreviousAppSpec {
  readonly key: MetaPreviousAppKey;
  readonly envPrefix: string;
  readonly label: string;
}

export const META_PREVIOUS_APP_SPECS: readonly MetaPreviousAppSpec[] = [
  { key: 'pages', envPrefix: 'CHANNEL_META_APP', label: 'Facebook Pages' },
  { key: 'instagram', envPrefix: 'CHANNEL_INSTAGRAM_APP', label: 'Instagram' },
  { key: 'threads', envPrefix: 'CHANNEL_THREADS_APP', label: 'Threads' },
  { key: 'whatsapp', envPrefix: 'CHANNEL_WHATSAPP_APP', label: 'WhatsApp' },
  { key: 'ads', envPrefix: 'CHANNEL_META_ADS_APP', label: 'Meta Ads (read)' },
  { key: 'adsWrite', envPrefix: 'CHANNEL_META_ADS_WRITE_APP', label: 'Meta Ads (write)' },
];

const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

// Strict ISO 8601 instant parser requiring a real calendar date, time, and explicit timezone offset (`Z` or `±HH:MM`).
// Returns epoch milliseconds or `null` when malformed (fail-closed).
export function parseMetaPreviousUntilMs(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const match = ISO_INSTANT_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? '';
  const ms = fracRaw === '' ? 0 : Number(fracRaw.slice(0, 3).padEnd(3, '0'));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }
  let offsetMs = 0;
  if (match[8] !== undefined) {
    const sign = match[8] === '-' ? -1 : 1;
    const offHour = Number(match[9]);
    const offMin = Number(match[10]);
    if (offHour > 23 || offMin > 59) return null;
    offsetMs = sign * (offHour * 60 + offMin) * 60_000;
  }
  return utcCheck.getTime() - offsetMs;
}

export interface MetaPreviousAllowInput {
  readonly verifyPrevious?: boolean | undefined;
  readonly verifyPreviousUntil?: MetaPreviousUntilInput;
  readonly fallback?: boolean | undefined;
  readonly fallbackUntil?: MetaPreviousUntilInput;
  readonly now?: number | undefined;
}

function resolveWindow(flag: boolean | undefined, until: MetaPreviousUntilInput, now: number): boolean {
  if (flag === false) return false;
  if (until !== undefined) {
    const untilMs = parseMetaPreviousUntilMs(until);
    if (untilMs === null || !Number.isFinite(now) || now >= untilMs) return false;
    return true;
  }
  return flag ?? true;
}

// Evaluates whether *_PREVIOUS signatures are accepted at `now`.
// Per-app settings (`verifyPrevious` / `verifyPreviousUntil`) override global fallback settings (`fallback` / `fallbackUntil`).
// Fails closed when explicitly false, expired (`now >= until`), malformed (`until` fails to parse), or `now` is non-finite.
export function isMetaPreviousSignatureAllowed(input: MetaPreviousAllowInput): boolean {
  const now = input.now ?? Date.now();
  if (input.verifyPrevious === false) return false;
  if (input.verifyPrevious !== undefined || input.verifyPreviousUntil !== undefined) {
    return resolveWindow(input.verifyPrevious, input.verifyPreviousUntil, now);
  }
  return resolveWindow(input.fallback, input.fallbackUntil, now);
}

export interface MetaPreviousPolicy {
  readonly verifyPrevious: boolean | undefined;
  readonly verifyPreviousUntil: string | undefined;
  readonly fallback: boolean;
  readonly fallbackUntil: string | undefined;
}

export type MetaPreviousPolicyMap = Record<MetaPreviousAppKey, MetaPreviousPolicy>;

export interface MetaPreviousEnvInput {
  readonly CHANNEL_META_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_META_APP_ID?: string | undefined;
  readonly CHANNEL_META_APP_SECRET?: string | undefined;
  readonly CHANNEL_META_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_INSTAGRAM_APP_ID?: string | undefined;
  readonly CHANNEL_INSTAGRAM_APP_SECRET?: string | undefined;
  readonly CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_THREADS_APP_ID?: string | undefined;
  readonly CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_META_ADS_APP_ID?: string | undefined;
  readonly CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
  readonly CHANNEL_META_ADS_WRITE_APP_ID?: string | undefined;
  readonly CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES?: string | undefined;
  readonly CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL?: string | undefined;
}

function parseBooleanSetting(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  // Fail closed if an unvalidated config object carries a malformed boolean string.
  return false;
}

function trimOptional(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

// Resolves per-app cutover settings from config/env, enforcing global fallback and shared-app-ID consistency.
export function resolveMetaPreviousPolicies(config: MetaPreviousEnvInput): MetaPreviousPolicyMap {
  const globalFlag = parseBooleanSetting(config.CHANNEL_META_PREVIOUS_SIGNATURES) ?? true;
  const globalUntil = trimOptional(config.CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL);

  const entries: Record<
    MetaPreviousAppKey,
    { appId: string | undefined; flag: boolean | undefined; until: string | undefined }
  > = {
    pages: {
      appId: trimOptional(config.CHANNEL_META_APP_ID),
      flag: parseBooleanSetting(config.CHANNEL_META_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
    instagram: {
      appId: trimOptional(config.CHANNEL_INSTAGRAM_APP_ID),
      flag: parseBooleanSetting(config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
    threads: {
      appId: trimOptional(config.CHANNEL_THREADS_APP_ID),
      flag: parseBooleanSetting(config.CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
    whatsapp: {
      appId: undefined,
      flag: parseBooleanSetting(config.CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
    ads: {
      appId: trimOptional(config.CHANNEL_META_ADS_APP_ID),
      flag: parseBooleanSetting(config.CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
    adsWrite: {
      appId: trimOptional(config.CHANNEL_META_ADS_WRITE_APP_ID),
      flag: parseBooleanSetting(config.CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES),
      until: trimOptional(config.CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL),
    },
  };

  // When Pages is unset and Instagram inherits CHANNEL_META_APP_SECRET_PREVIOUS, also inherit Pages cutover settings if Instagram's are unset.
  if (
    !trimOptional(config.CHANNEL_META_APP_SECRET) &&
    trimOptional(config.CHANNEL_INSTAGRAM_APP_SECRET) &&
    entries.instagram.flag === undefined &&
    entries.instagram.until === undefined
  ) {
    entries.instagram = {
      ...entries.instagram,
      flag: entries.pages.flag,
      until: entries.pages.until,
    };
  }

  // If multiple entries share the same Meta app ID, any explicit cutover on one applies across the shared app (fail closed on conflict).
  const byAppId = new Map<string, Array<{ flag: boolean | undefined; until: string | undefined }>>();
  for (const key of META_PREVIOUS_APP_KEYS) {
    const entry = entries[key];
    if (!entry.appId) continue;
    const list = byAppId.get(entry.appId) ?? [];
    list.push({ flag: entry.flag, until: entry.until });
    byAppId.set(entry.appId, list);
  }

  const out = {} as MetaPreviousPolicyMap;
  for (const key of META_PREVIOUS_APP_KEYS) {
    const entry = entries[key];
    let flag = entry.flag;
    let until = entry.until;
    if (entry.appId) {
      const siblings = byAppId.get(entry.appId) ?? [];
      if (siblings.some((s) => s.flag === false)) {
        flag = false;
      } else {
        // Fail closed across siblings sharing the same Meta app ID: any malformed or earlier expiry governs the shared app.
        const siblingUntils = siblings.map((s) => s.until).filter((u): u is string => u !== undefined);
        if (siblingUntils.some((u) => parseMetaPreviousUntilMs(u) === null)) {
          until = siblingUntils.find((u) => parseMetaPreviousUntilMs(u) === null);
        } else if (siblingUntils.length > 0 && until === undefined) {
          until = siblingUntils.reduce((earliest, candidate) =>
            (parseMetaPreviousUntilMs(candidate) as number) < (parseMetaPreviousUntilMs(earliest) as number)
              ? candidate
              : earliest,
          );
        } else if (siblingUntils.length > 1 && until !== undefined) {
          until = siblingUntils.reduce((earliest, candidate) =>
            (parseMetaPreviousUntilMs(candidate) as number) < (parseMetaPreviousUntilMs(earliest) as number)
              ? candidate
              : earliest,
          );
        }
        if (flag === undefined) {
          const explicitFlag = siblings.find((s) => s.flag !== undefined)?.flag;
          if (explicitFlag !== undefined) flag = explicitFlag;
        }
      }
    }
    out[key] = {
      verifyPrevious: flag,
      verifyPreviousUntil: until,
      fallback: globalFlag,
      fallbackUntil: globalUntil,
    };
  }
  return out;
}

export function mergeAppPreviousCutover(
  depsAppFlag: boolean | undefined,
  depsAppUntil: MetaPreviousUntilInput,
  depsGroupFlag: boolean | undefined,
  depsGroupUntil: MetaPreviousUntilInput,
  configPolicy: MetaPreviousPolicy,
): { verifyPrevious: boolean | undefined; verifyPreviousUntil: MetaPreviousUntilInput } {
  if (depsAppFlag !== undefined || depsAppUntil !== undefined) {
    return { verifyPrevious: depsAppFlag, verifyPreviousUntil: depsAppUntil };
  }
  if (depsGroupFlag !== undefined || depsGroupUntil !== undefined) {
    return { verifyPrevious: depsGroupFlag, verifyPreviousUntil: depsGroupUntil };
  }
  if (configPolicy.verifyPrevious !== undefined || configPolicy.verifyPreviousUntil !== undefined) {
    return {
      verifyPrevious: configPolicy.verifyPrevious,
      verifyPreviousUntil: configPolicy.verifyPreviousUntil,
    };
  }
  return {
    verifyPrevious: configPolicy.fallback,
    verifyPreviousUntil: configPolicy.fallbackUntil,
  };
}
