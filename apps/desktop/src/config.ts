// SPDX-License-Identifier: AGPL-3.0-only
// What Ludy Desktop is pointed at (ADR-0055 slice 2, #4515/#4567/#4884/#4885/#7061). Packaged builds default to Ludy Cloud
// (app https://app.ludy.vn, API https://api.ludy.vn, stamped at build time in dist/config.js) with no secret baked in; dev runs keep null unless configured.
//   - LUDY_URL (or `ludyUrl` in config.json in the user data folder): overrides the built-in Ludy web app address.
//   - LUDY_API_URL (or `ludyApiUrl` in config.json in the user data folder): overrides the built-in Ludy API address.
//   - LUDY_DESKTOP_UPDATE_URL (or `updateUrl`): the folder that holds the update feed (RELEASES / release-manifest.json / packages).
//   - LUDY_DESKTOP_UPDATE_ORIGIN (or `updateOrigin`): optional origin pin that the update feed URL must match.
//   - LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1 (or `updatePublisherThumbprint`): optional Windows 40-hex signing certificate thumbprint pin.
//   - LUDY_DESKTOP_UPDATE_TEAM_ID (or `updateTeamId`): optional macOS 10-char Apple Developer Team ID pin.
// Precedence for Ludy address: explicit LUDY_URL env -> user config.json -> build-time packaged default.
// A value that is not a safe address is reported and ignored (never silently falling back to the default): the shell
// sends the member's token only to the configured Ludy origin, and loads no remote content at all.
import { APPLE_TEAM_ID_PATTERN, normalizeAppleTeamId } from './codesign.ts';
import { parseFeedOrigin, resolveFeedUrl, type FeedUrlOptions } from './update-feed.ts';

export const PACKAGED_DEFAULT_LUDY_URL = 'https://app.ludy.vn';
export const PACKAGED_DEFAULT_LUDY_API_URL = 'https://api.ludy.vn';
// Stamped into dist/config.js by scripts/build.mjs (and package.mjs / package-mac.mjs); null in source/unit tests.
export const BUILD_DEFAULT_LUDY_URL: string | null = null;
export const BUILD_DEFAULT_LUDY_API_URL: string | null = null;

export interface DesktopConfig {
  // The origin of the Ludy web app, or null when none (valid) is configured.
  ludyUrl: string | null;
  // The API origin of the Ludy deployment, or null when none (valid) is configured.
  // Optional on the interface for single-origin test fixtures; loadConfig/loadUpdateConfig always populate it.
  ludyApiUrl?: string | null | undefined;
  // The update feed folder URL without a trailing slash, or null: updates are off.
  updateUrl: string | null;
  // What is wrong with the configuration, in Vietnamese, for the tray. Empty when all is well.
  problems: string[];
}

export function resolveDesktopApiUrl(config: Pick<DesktopConfig, 'ludyUrl' | 'ludyApiUrl'>): string | null {
  return config.ludyApiUrl === undefined ? config.ludyUrl : config.ludyApiUrl;
}

export interface UpdatePolicyConfig extends DesktopConfig {
  ludyApiUrl: string | null;
  allowedUpdateOrigin: string | null;
  expectedPublisherThumbprint: string | null;
  expectedTeamId: string | null;
}

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

const SHA1_THUMBPRINT = /^[0-9a-fA-F]{40}$/;

// localhost, 127.0.0.1, [::1] and *.localhost: the development hosts where plain http is accepted for Ludy URL.
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
}

function parseHttpUrl(value: string): URL | string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return 'không phải một địa chỉ hợp lệ';
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    return 'phải dùng https (http chỉ cho localhost, 127.0.0.1 hoặc [::1])';
  }
  if (url.username !== '' || url.password !== '') return 'không được chứa tên người dùng hoặc mật khẩu';
  if (url.search !== '' || url.hash !== '') return 'không được chứa tham số hoặc đoạn #';
  return url;
}

// The Ludy deployment: an origin, nothing after it (allows internal HTTPS origins for self-hosted deployments).
export function parseLudyUrl(value: string): UrlCheck {
  const url = parseHttpUrl(value);
  if (typeof url === 'string') return { ok: false, reason: url };
  if (url.pathname !== '/') return { ok: false, reason: 'chỉ gồm địa chỉ gốc, không có đường dẫn' };
  return { ok: true, url: url.origin };
}

// The update feed folder: asks `<url>/RELEASES` (Windows) and `<url>/release-manifest.json`, with SSRF and origin-pinning checks.
export function parseUpdateUrl(value: string, options: FeedUrlOptions = {}): UrlCheck {
  return resolveFeedUrl(value, options);
}

export interface ConfigSources {
  env: Readonly<Record<string, string | undefined>>;
  // The text of config.json in the user data folder, or null when there is none.
  configFile: string | null;
  // Optional override for BUILD_DEFAULT_LUDY_URL (primarily for tests).
  defaultLudyUrl?: string | null | undefined;
  // Optional override for BUILD_DEFAULT_LUDY_API_URL (primarily for tests).
  defaultLudyApiUrl?: string | null | undefined;
}

interface RawFileConfig {
  ludyUrl?: string;
  ludyApiUrl?: string;
  updateUrl?: string;
  updateOrigin?: string;
  updatePublisherThumbprint?: string;
  updateTeamId?: string;
  parseFailed?: boolean;
  invalidLudyType?: boolean;
  invalidLudyApiType?: boolean;
  invalidUpdateType?: boolean;
  invalidOriginType?: boolean;
  invalidThumbprintType?: boolean;
  invalidTeamIdType?: boolean;
}

function readFileConfig(text: string | null, problems: string[]): RawFileConfig {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    const record = parsed as Record<string, unknown>;
    const out: RawFileConfig = {};
    if (Object.hasOwn(record, 'ludyUrl') && record.ludyUrl !== undefined) {
      if (typeof record.ludyUrl === 'string') out.ludyUrl = record.ludyUrl;
      else {
        out.invalidLudyType = true;
        problems.push('ludyUrl trong config.json phải là chuỗi');
      }
    }
    if (Object.hasOwn(record, 'ludyApiUrl') && record.ludyApiUrl !== undefined) {
      if (typeof record.ludyApiUrl === 'string') out.ludyApiUrl = record.ludyApiUrl;
      else {
        out.invalidLudyApiType = true;
        problems.push('ludyApiUrl trong config.json phải là chuỗi');
      }
    }
    if (Object.hasOwn(record, 'updateUrl') && record.updateUrl !== undefined) {
      if (typeof record.updateUrl === 'string') out.updateUrl = record.updateUrl;
      else {
        out.invalidUpdateType = true;
        problems.push('updateUrl trong config.json phải là chuỗi');
      }
    }
    if (Object.hasOwn(record, 'updateOrigin') && record.updateOrigin !== undefined) {
      if (typeof record.updateOrigin === 'string') out.updateOrigin = record.updateOrigin;
      else {
        out.invalidOriginType = true;
        problems.push('updateOrigin trong config.json phải là chuỗi');
      }
    }
    if (Object.hasOwn(record, 'updatePublisherThumbprint') && record.updatePublisherThumbprint !== undefined) {
      if (typeof record.updatePublisherThumbprint === 'string') out.updatePublisherThumbprint = record.updatePublisherThumbprint;
      else {
        out.invalidThumbprintType = true;
        problems.push('updatePublisherThumbprint trong config.json phải là chuỗi');
      }
    }
    if (Object.hasOwn(record, 'updateTeamId') && record.updateTeamId !== undefined) {
      if (typeof record.updateTeamId === 'string') out.updateTeamId = record.updateTeamId;
      else {
        out.invalidTeamIdType = true;
        problems.push('updateTeamId trong config.json phải là chuỗi');
      }
    }
    return out;
  } catch {
    problems.push('config.json không đọc được (phải là JSON dạng {"ludyUrl": "..."})');
    return { parseFailed: true };
  }
}

export function loadUpdateConfig(sources: ConfigSources): UpdatePolicyConfig {
  const problems: string[] = [];
  const file = readFileConfig(sources.configFile, problems);
  const envLudy = sources.env.LUDY_URL?.trim();
  const envLudyApi = sources.env.LUDY_API_URL?.trim();
  const envUpdate = sources.env.LUDY_DESKTOP_UPDATE_URL?.trim();
  const envOrigin = sources.env.LUDY_DESKTOP_UPDATE_ORIGIN?.trim();
  const envThumbprint = sources.env.LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1?.trim();
  const envTeamId = sources.env.LUDY_DESKTOP_UPDATE_TEAM_ID?.trim();

  const fileLudySet = Boolean(file.parseFailed || file.invalidLudyType || (file.ludyUrl !== undefined && file.ludyUrl.trim() !== ''));
  const fileLudyApiSet = Boolean(file.parseFailed || file.invalidLudyApiType || (file.ludyApiUrl !== undefined && file.ludyApiUrl.trim() !== ''));
  const explicitLudy = Boolean(envLudy || fileLudySet);
  const explicitLudyApi = Boolean(envLudyApi || fileLudyApiSet);
  const configuredDefault = sources.defaultLudyUrl !== undefined ? sources.defaultLudyUrl : BUILD_DEFAULT_LUDY_URL;
  const defaultLudy = configuredDefault?.trim() || undefined;
  const configuredDefaultApi = sources.defaultLudyApiUrl !== undefined ? sources.defaultLudyApiUrl : BUILD_DEFAULT_LUDY_API_URL;
  const defaultLudyApi = configuredDefaultApi?.trim() || undefined;
  const ludyRaw = file.parseFailed ? undefined : envLudy || (fileLudySet ? file.ludyUrl : defaultLudy);
  const ludyApiRaw = file.parseFailed ? undefined : envLudyApi || (fileLudyApiSet ? file.ludyApiUrl : undefined);
  const updateRaw = envUpdate || file.updateUrl;
  const originRaw = envOrigin || file.updateOrigin?.trim() || '';
  const thumbprintRaw = envThumbprint || file.updatePublisherThumbprint?.trim() || '';
  const teamIdRaw = envTeamId || file.updateTeamId?.trim() || '';

  let ludyUrl: string | null = null;
  if (ludyRaw) {
    const checked = parseLudyUrl(ludyRaw);
    if (checked.ok) ludyUrl = checked.url;
    else problems.push(`Địa chỉ Ludy ${checked.reason}`);
  }

  let ludyApiUrl: string | null = null;
  if (explicitLudyApi) {
    if (!file.parseFailed && ludyApiRaw) {
      const checked = parseLudyUrl(ludyApiRaw);
      if (checked.ok) {
        if (ludyUrl !== null) ludyApiUrl = checked.url;
      } else {
        problems.push(`Địa chỉ API Ludy ${checked.reason}`);
      }
    }
  } else if (ludyUrl !== null) {
    if (explicitLudy) {
      ludyApiUrl = ludyUrl === PACKAGED_DEFAULT_LUDY_URL ? PACKAGED_DEFAULT_LUDY_API_URL : ludyUrl;
    } else if (defaultLudyApi) {
      const checked = parseLudyUrl(defaultLudyApi);
      if (checked.ok) ludyApiUrl = checked.url;
      else problems.push(`Địa chỉ API Ludy ${checked.reason}`);
    } else {
      ludyApiUrl = ludyUrl === PACKAGED_DEFAULT_LUDY_URL ? PACKAGED_DEFAULT_LUDY_API_URL : ludyUrl;
    }
  }

  let allowedUpdateOrigin: string | null = null;
  let originInvalid = Boolean(!envOrigin && file.invalidOriginType);
  if (originRaw) {
    const checkedOrigin = parseFeedOrigin(originRaw);
    if (checkedOrigin.ok) allowedUpdateOrigin = checkedOrigin.url;
    else {
      originInvalid = true;
      problems.push(`Địa chỉ gốc cập nhật được ghim ${checkedOrigin.reason}`);
    }
  }

  let expectedPublisherThumbprint: string | null = null;
  let thumbprintInvalid = Boolean(!envThumbprint && file.invalidThumbprintType);
  if (thumbprintRaw) {
    if (SHA1_THUMBPRINT.test(thumbprintRaw)) expectedPublisherThumbprint = thumbprintRaw.toLowerCase();
    else {
      thumbprintInvalid = true;
      problems.push('Mã chứng chỉ ký cập nhật (SHA-1) phải gồm đúng 40 ký tự hex');
    }
  }

  let expectedTeamId: string | null = null;
  let teamIdInvalid = Boolean(!envTeamId && file.invalidTeamIdType);
  if (teamIdRaw) {
    const normalized = normalizeAppleTeamId(teamIdRaw);
    if (normalized && APPLE_TEAM_ID_PATTERN.test(normalized)) expectedTeamId = normalized;
    else {
      teamIdInvalid = true;
      problems.push('Mã định danh nhóm Apple (Team ID) phải gồm đúng 10 ký tự chữ và số');
    }
  }

  let updateUrl: string | null = null;
  if (updateRaw && !(file.invalidUpdateType && !envUpdate)) {
    if (originInvalid || thumbprintInvalid || teamIdInvalid) {
      // Fail closed when pinning policy is invalid so an unverified feed cannot run.
      updateUrl = null;
    } else {
      const checked = parseUpdateUrl(updateRaw, { ludyUrl, allowedOrigin: allowedUpdateOrigin });
      if (checked.ok) updateUrl = checked.url;
      else problems.push(`Địa chỉ cập nhật ${checked.reason}`);
    }
  }

  return { ludyUrl, ludyApiUrl, updateUrl, allowedUpdateOrigin, expectedPublisherThumbprint, expectedTeamId, problems };
}

export function loadConfig(sources: ConfigSources): DesktopConfig {
  const full = loadUpdateConfig(sources);
  return { ludyUrl: full.ludyUrl, ludyApiUrl: full.ludyApiUrl ?? null, updateUrl: full.updateUrl, problems: full.problems };
}
