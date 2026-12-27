// SPDX-License-Identifier: AGPL-3.0-only
// Shared HTTP edge kit for Ludy public pages (#8199): bio pages, short links, email clicks, and other
// unauthenticated public surfaces. Pure Node.js + Hono, AGPL-clean, zero third-party scripts, no DOS service.
//
// Provides:
// - isAutomated(ua): one bot/preview/mail-scanner filter across short-link, bio-page, and email-click.
// - WindowRateLimiter + rateLimit(): fair per-IP + per-target + per-IP-per-target hourly share limiting,
//   plus an HMAC-signed lightweight challenge (zero-JS arithmetic for HTML forms, SHA-256 PoW for JSON)
//   triggered only after the first per-IP burst limit trips.
// - formError(): re-renders HTML with a Vietnamese message (role="alert") for browser form posts, while
//   returning RFC 7807 application/problem+json for JSON clients.
// - PUBLIC_THEME_TOKENS / PUBLIC_CSS_TOKENS / contrastRatio(): shared public-page CSS custom properties
//   with WCAG 1.4.11 (>= 3:1) field borders in both light and dark schemes.
// - ConcurrencySemaphore: bounded concurrent full-blob reads with guaranteed permit release and 503 BUSY.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { DomainError } from '@ludy/kernel-runtime';
import type { RateLimiter } from './rate-limit.ts';

// ---------------------------------------------------------------------------
// 1. Unified bot / link-preview / mail-scanner filter (C1 / C5)
// ---------------------------------------------------------------------------

// Real people open links inside in-app webviews (Zalo, Facebook/Messenger, Instagram, Telegram, TikTok),
// which identify themselves with standard browser tokens (Mozilla/5.0, AppleWebKit, etc.).
// Preview fetchers, crawlers, mail security scanners, headless browsers, and CLI HTTP clients are automated:
// they still receive safe redirects, but never inflate click metrics.
const BARE_ZALO_FETCHER = /^zalo(?:\s*\/[\d.]+)?$/i;
const AUTOMATED_PATTERNS = new RegExp(
  [
    // General crawlers, spiders, link previews, and bots (bot not followed by a-z avoids words like "both").
    'bot(?![a-z])',
    'crawl',
    'spider',
    'slurp',
    'preview',
    'prerender',
    'prefetch',
    'unfurl',
    // Social / messaging preview fetchers (in-app browsers like Zalo android/iOS, FBAV/FBIOS, Telegram WebView do not match).
    'facebookexternalhit',
    'facebookcatalog',
    'meta-externalagent',
    'meta-externalfetcher',
    'zalo(?:pc)?-?bot',
    'zalopreview',
    'whatsapp\\/',
    'embedly',
    'skypeuripreview',
    'vkshare',
    'outbrain',
    'w3c_validator',
    'pinterest\\/',
    // Email security scanners & link/image proxies (Outlook Safe Links, Microsoft Office, Gmail proxy, Proofpoint, Mimecast...).
    'safelinks',
    'microsoft\\s{1,4}office',
    'ms-office',
    'msoffice',
    'officeprotocol',
    'microsoft-defender',
    'googleimageproxy',
    'ggpht\\.com',
    'google-safety',
    'google-read-aloud',
    'apis-google',
    'mediapartners-google',
    'feedfetcher-google',
    'google-inspectiontool',
    'appengine-google',
    'yahoomailproxy',
    'proofpoint',
    'mimecast',
    'barracuda',
    'fortimail',
    'messagelabs',
    'ironport',
    'symantec',
    'sophos',
    'trendmicro',
    'fireeye',
    'zscaler',
    'urlscan',
    'virustotal',
    'agari',
    // Headless browsers and scripted HTTP clients.
    'headless',
    'puppeteer',
    'playwright',
    'selenium',
    'phantomjs',
    '\\bjsdom\\b',
    '\\bcurl\\b',
    '\\bwget\\b',
    '\\bhttpie\\b',
    '\\bpython\\b',
    'python-',
    'aiohttp',
    'httpx',
    'okhttp',
    'go-http-client',
    'apache-httpclient',
    '\\bjava\\/',
    'axios\\/',
    'node-fetch',
    '\\bundici\\b',
    'libwww-perl',
    'scrapy',
    'postmanruntime',
    'insomnia\\/',
  ].join('|'),
  'i',
);

export function isAutomated(userAgent: string | undefined): boolean {
  if (!userAgent) return true;
  const trimmed = userAgent.trim();
  if (trimmed.length === 0) return true;
  if (BARE_ZALO_FETCHER.test(trimmed)) return true;
  return AUTOMATED_PATTERNS.test(trimmed);
}

// ---------------------------------------------------------------------------
// 2. Shared HTML escaping, CSP, and WCAG 1.4.11 public CSS tokens (F11)
// ---------------------------------------------------------------------------

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

export const PUBLIC_PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const PUBLIC_PAGE_HEADERS = {
  'content-security-policy': PUBLIC_PAGE_CSP,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
} as const;

export interface PublicThemeScheme {
  readonly bg: string;
  readonly fg: string;
  readonly muted: string;
  readonly card: string;
  readonly line: string;
  readonly fieldBorder: string;
  readonly accent: string;
  readonly accentFg: string;
  readonly focus: string;
  readonly errorBg: string;
  readonly errorFg: string;
  readonly errorBorder: string;
}

// Field border #71717a measures 4.63:1 on #fafafa / 4.83:1 on #ffffff (light) and 4.12:1 on #09090b / 3.67:1 on #18181b (dark),
// exceeding WCAG 1.4.11 non-text contrast (>= 3:1) against both inner and adjacent surfaces in both schemes.
export const PUBLIC_THEME_TOKENS: { readonly light: PublicThemeScheme; readonly dark: PublicThemeScheme } = {
  light: {
    bg: '#fafafa',
    fg: '#18181b',
    muted: '#52525b',
    card: '#ffffff',
    line: '#d4d4d8',
    fieldBorder: '#71717a',
    accent: '#18181b',
    accentFg: '#fafafa',
    focus: '#18181b',
    errorBg: '#fef2f2',
    errorFg: '#b91c1c',
    errorBorder: '#dc2626',
  },
  dark: {
    bg: '#09090b',
    fg: '#fafafa',
    muted: '#a1a1aa',
    card: '#18181b',
    line: '#3f3f46',
    fieldBorder: '#71717a',
    accent: '#fafafa',
    accentFg: '#09090b',
    focus: '#fafafa',
    errorBg: '#2c0b0e',
    errorFg: '#fca5a5',
    errorBorder: '#f87171',
  },
} as const;

function cssVarsFor(scheme: PublicThemeScheme): string {
  return [
    `--bg: ${scheme.bg}`,
    `--fg: ${scheme.fg}`,
    `--muted: ${scheme.muted}`,
    `--card: ${scheme.card}`,
    `--line: ${scheme.line}`,
    `--field-border: ${scheme.fieldBorder}`,
    `--accent: ${scheme.accent}`,
    `--accent-fg: ${scheme.accentFg}`,
    `--focus: ${scheme.focus}`,
    `--error-bg: ${scheme.errorBg}`,
    `--error-fg: ${scheme.errorFg}`,
    `--error-border: ${scheme.errorBorder}`,
  ].join('; ');
}

export const PUBLIC_CSS_TOKENS = `:root { color-scheme: light dark; ${cssVarsFor(PUBLIC_THEME_TOKENS.light)}; }\n@media (prefers-color-scheme: dark) { :root { ${cssVarsFor(PUBLIC_THEME_TOKENS.dark)}; } }`;

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new RangeError(`Expected 6-digit hex color, got ${hex}`);
  const raw = m[1]!;
  const channels = [0, 2, 4].map((offset) => {
    const s = parseInt(raw.slice(offset, offset + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

// WCAG 2.1 contrast ratio between two 6-digit hex colors (1.0 to 21.0).
export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------------------------------------------------------------------------
// 3. Fair windowed rate limiting & zero-third-party challenge (S5 / F2)
// ---------------------------------------------------------------------------

export interface WindowRateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
  readonly reservationId?: number | undefined;
}

export interface WindowRateLimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface WindowStamp {
  readonly id: number;
  readonly at: number;
}

// Bounded rolling-window rate limiter for fair hourly (or arbitrary-window) per-(IP, target) shares.
// Tracks exact timestamps per key (capped at `limit`), never drops an active key to hand out fresh budget,
// and fails closed with Retry-After when the map is saturated.
export class WindowRateLimiter {
  private readonly entries = new Map<string, WindowStamp[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private nextId = 1;
  private fullUntil = 0;

  constructor(options: WindowRateLimiterOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('limit must be a positive integer');
    if (!Number.isInteger(options.windowMs) || options.windowMs < 1000) throw new Error('windowMs must be an integer >= 1000');
    const maxKeys = options.maxKeys ?? 100_000;
    if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error('maxKeys must be a positive integer');
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.maxKeys = maxKeys;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(stamps: WindowStamp[], cutoff: number): WindowStamp[] {
    let i = 0;
    while (i < stamps.length && stamps[i]!.at <= cutoff) i += 1;
    return i === 0 ? stamps : stamps.slice(i);
  }

  private makeRoom(now: number): boolean {
    if (now < this.fullUntil) return false;
    const cutoff = now - this.windowMs;
    let soonest = Number.POSITIVE_INFINITY;
    for (const [key, stamps] of this.entries) {
      const active = this.prune(stamps, cutoff);
      if (active.length === 0) {
        this.entries.delete(key);
      } else {
        this.entries.set(key, active);
        // Key becomes empty when its newest stamp expires.
        soonest = Math.min(soonest, active[active.length - 1]!.at + this.windowMs);
      }
    }
    if (this.entries.size < this.maxKeys) return true;
    this.fullUntil = soonest;
    return false;
  }

  peek(key: string): WindowRateLimitDecision {
    const now = this.now();
    const existing = this.entries.get(key);
    if (!existing) return { allowed: true, retryAfterSeconds: 0 };
    const active = this.prune(existing, now - this.windowMs);
    if (active.length < this.limit) return { allowed: true, retryAfterSeconds: 0 };
    const waitMs = Math.max(1000, active[0]!.at + this.windowMs - now);
    return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1000) };
  }

  take(key: string): WindowRateLimitDecision {
    const now = this.now();
    const existing = this.entries.get(key);
    if (!existing && this.entries.size >= this.maxKeys && !this.makeRoom(now)) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((this.fullUntil - now) / 1000)) };
    }
    const active = existing ? this.prune(existing, now - this.windowMs) : [];
    if (active.length >= this.limit) {
      this.entries.set(key, active);
      const waitMs = Math.max(1000, active[0]!.at + this.windowMs - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1000) };
    }
    const id = this.nextId++;
    active.push({ id, at: now });
    this.entries.set(key, active);
    return { allowed: true, retryAfterSeconds: 0, reservationId: id };
  }

  // Refunds a specific reservation (or the most recent stamp if omitted) when a request never reached the DB cap.
  refund(key: string, reservationId?: number): void {
    const existing = this.entries.get(key);
    if (!existing || existing.length === 0) return;
    if (reservationId !== undefined) {
      const idx = existing.findIndex((s) => s.id === reservationId);
      if (idx === -1) return;
      existing.splice(idx, 1);
    } else {
      existing.pop();
    }
    if (existing.length === 0) this.entries.delete(key);
  }
}

export type EdgeChallengeKind = 'math' | 'pow';

export interface EdgeChallengePrompt {
  readonly kind: EdgeChallengeKind;
  readonly token: string;
  readonly expiresAt: number;
  readonly prompt?: string | undefined;
  readonly difficulty?: number | undefined;
}

const DEFAULT_CHALLENGE_TTL_MS = 5 * 60_000;
export const DEFAULT_POW_DIFFICULTY = 14;
const MAX_POW_DIFFICULTY = 24;
const CHALLENGE_MAX_NONCES = 50_000;

// Bounded replay guard for single-use challenge nonces.
export class ChallengeStore {
  private readonly used = new Map<string, number>();
  private readonly maxEntries: number;
  private fullUntil = 0;

  constructor(maxEntries = CHALLENGE_MAX_NONCES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer');
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.used.size;
  }

  consume(nonce: string, expiresAt: number, nowMs: number): boolean {
    if (this.used.has(nonce)) return false;
    if (this.used.size >= this.maxEntries) {
      if (nowMs < this.fullUntil) return false;
      let soonest = Number.POSITIVE_INFINITY;
      for (const [k, exp] of this.used) {
        if (exp <= nowMs) this.used.delete(k);
        else soonest = Math.min(soonest, exp);
      }
      if (this.used.size >= this.maxEntries) {
        this.fullUntil = soonest;
        return false;
      }
      this.fullUntil = 0;
    }
    this.used.set(nonce, expiresAt);
    return true;
  }
}

interface ChallengePayload {
  readonly v: 1;
  readonly k: EdgeChallengeKind;
  readonly n: string;
  readonly exp: number;
  readonly a?: number | undefined;
  readonly b?: number | undefined;
  readonly d?: number | undefined;
}

function challengeMac(secret: string | Buffer, payloadB64: string, ipKey: string, target: string): Buffer {
  return createHmac('sha256', secret)
    .update('ludy:public-edge-challenge:v1\0')
    .update(payloadB64)
    .update('\0')
    .update(ipKey)
    .update('\0')
    .update(target)
    .digest();
}

export function deriveEdgeChallengeSecret(baseSecret: string | Buffer | undefined): Buffer {
  if (baseSecret && baseSecret.length > 0) {
    return createHmac('sha256', baseSecret).update('ludy:public-edge-challenge-key:v1').digest();
  }
  return randomBytes(32);
}

export function issueEdgeChallenge(opts: {
  readonly kind: EdgeChallengeKind;
  readonly ipKey: string;
  readonly target: string;
  readonly secret: string | Buffer;
  readonly difficulty?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly nowMs?: number | undefined;
}): EdgeChallengePrompt {
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = opts.ttlMs ?? DEFAULT_CHALLENGE_TTL_MS;
  const expiresAt = nowMs + ttlMs;
  const nonce = randomBytes(12).toString('base64url');
  let payload: ChallengePayload;
  let prompt: string | undefined;
  let difficulty: number | undefined;
  if (opts.kind === 'math') {
    const raw = randomBytes(2);
    const a = 2 + (raw[0]! % 8);
    const b = 2 + (raw[1]! % 8);
    payload = { v: 1, k: 'math', n: nonce, exp: expiresAt, a, b };
    prompt = `${a} + ${b} = ?`;
  } else {
    difficulty = Math.max(4, Math.min(MAX_POW_DIFFICULTY, opts.difficulty ?? DEFAULT_POW_DIFFICULTY));
    payload = { v: 1, k: 'pow', n: nonce, exp: expiresAt, d: difficulty };
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const macB64 = challengeMac(opts.secret, payloadB64, opts.ipKey, opts.target).toString('base64url');
  const token = `${payloadB64}.${macB64}`;
  return {
    kind: opts.kind,
    token,
    expiresAt,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(difficulty !== undefined ? { difficulty } : {}),
  };
}

function hasLeadingZeroBits(digest: Uint8Array, bits: number): boolean {
  let remaining = bits;
  for (let i = 0; i < digest.length && remaining > 0; i += 1) {
    const byte = digest[i]!;
    if (remaining >= 8) {
      if (byte !== 0) return false;
      remaining -= 8;
    } else {
      const mask = 0xff << (8 - remaining);
      return (byte & mask) === 0;
    }
  }
  return remaining <= 0;
}

export function solveProofOfWork(token: string, difficulty: number, maxIterations = 2_000_000): string {
  const bits = Math.max(1, Math.min(MAX_POW_DIFFICULTY, difficulty));
  for (let i = 0; i < maxIterations; i += 1) {
    const candidate = i.toString(36);
    const digest = createHash('sha256').update(`${token}:${candidate}`, 'utf8').digest();
    if (hasLeadingZeroBits(digest, bits)) return candidate;
  }
  throw new Error('proof-of-work search exceeded maxIterations');
}

export function verifyEdgeChallenge(opts: {
  readonly token: string | undefined;
  readonly expectedKind?: EdgeChallengeKind | undefined;
  readonly answer?: string | undefined;
  readonly nonce?: string | undefined;
  readonly ipKey: string;
  readonly target: string;
  readonly secret: string | Buffer;
  readonly store: ChallengeStore;
  readonly nowMs?: number | undefined;
}): boolean {
  if (!opts.token || opts.token.length > 512) return false;
  const dot = opts.token.indexOf('.');
  if (dot <= 0 || dot !== opts.token.lastIndexOf('.')) return false;
  const payloadB64 = opts.token.slice(0, dot);
  const macB64 = opts.token.slice(dot + 1);
  if (!payloadB64 || !macB64 || !/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(macB64)) return false;

  const expectedMac = challengeMac(opts.secret, payloadB64, opts.ipKey, opts.target);
  const providedMac = Buffer.from(macB64, 'base64url');
  if (providedMac.length !== expectedMac.length || !timingSafeEqual(providedMac, expectedMac)) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const p = parsed as Partial<ChallengePayload>;
  if (p.v !== 1 || typeof p.n !== 'string' || p.n.length < 8 || typeof p.exp !== 'number' || !Number.isFinite(p.exp)) return false;
  if (opts.expectedKind !== undefined && p.k !== opts.expectedKind) return false;

  const nowMs = opts.nowMs ?? Date.now();
  if (nowMs > p.exp) return false;

  let solved = false;
  if (p.k === 'math') {
    if (typeof p.a !== 'number' || typeof p.b !== 'number' || !Number.isInteger(p.a) || !Number.isInteger(p.b)) return false;
    const rawAns = opts.answer?.trim() ?? '';
    if (!/^[0-9]{1,3}$/.test(rawAns)) return false;
    solved = Number(rawAns) === p.a + p.b;
  } else if (p.k === 'pow') {
    if (typeof p.d !== 'number' || !Number.isInteger(p.d) || p.d < 1 || p.d > MAX_POW_DIFFICULTY) return false;
    const rawNonce = opts.nonce?.trim() ?? '';
    if (!rawNonce || rawNonce.length > 64) return false;
    const digest = createHash('sha256').update(`${opts.token}:${rawNonce}`, 'utf8').digest();
    solved = hasLeadingZeroBits(digest, p.d);
  }
  if (!solved) return false;

  return opts.store.consume(p.n, p.exp, nowMs);
}

export interface PublicRateLimitOptions {
  readonly ipKey: string;
  readonly target: string;
  readonly perIp: RateLimiter;
  readonly perTarget: RateLimiter;
  readonly perIpPerTarget?: WindowRateLimiter | undefined;
  readonly challenge?:
    | {
        readonly secret: string | Buffer;
        readonly store: ChallengeStore;
        readonly kind: EdgeChallengeKind;
        readonly token?: string | undefined;
        readonly answer?: string | undefined;
        readonly nonce?: string | undefined;
        readonly difficulty?: number | undefined;
        readonly nowMs?: number | undefined;
      }
    | undefined;
  readonly onUntrustedProxy?: (() => void) | undefined;
}

export type PublicRateLimitResult =
  | {
      readonly allowed: true;
      readonly challengePassed: boolean;
      readonly refundNotStored: () => void;
    }
  | {
      readonly allowed: false;
      readonly scope: 'per_ip' | 'per_target' | 'per_ip_target_hour';
      readonly retryAfterSeconds: number;
      readonly challenge: EdgeChallengePrompt | null;
    };

// Fair public-page rate limiter:
// 1. Enforces the per-(IP, target) hourly fair share first (never bypassed by challenges, so one IP can never
//    exhaust a bio page's 30/hr DB cap and lock out other visitors).
// 2. Enforces the per-target minute cap.
// 3. Enforces the per-IP minute burst limit; when it trips, issues a lightweight zero-third-party challenge
//    (or accepts a valid single-use solved challenge while still charging the fair hourly and target budgets).
export function rateLimit(c: Context, opts: PublicRateLimitOptions): PublicRateLimitResult {
  const pairKey = `${opts.ipKey}\0${opts.target}`;

  if (opts.perIpPerTarget) {
    const sharePeek = opts.perIpPerTarget.peek(pairKey);
    if (!sharePeek.allowed) {
      opts.onUntrustedProxy?.();
      c.header('retry-after', String(sharePeek.retryAfterSeconds));
      return {
        allowed: false,
        scope: 'per_ip_target_hour',
        retryAfterSeconds: sharePeek.retryAfterSeconds,
        challenge: null,
      };
    }
  }

  const targetPeek = opts.perTarget.peek(opts.target);
  if (!targetPeek.allowed) {
    c.header('retry-after', String(targetPeek.retryAfterSeconds));
    return {
      allowed: false,
      scope: 'per_target',
      retryAfterSeconds: targetPeek.retryAfterSeconds,
      challenge: null,
    };
  }

  const ipDecision = opts.perIp.take(opts.ipKey);
  let challengePassed = false;
  if (!ipDecision.allowed) {
    opts.onUntrustedProxy?.();
    if (opts.challenge) {
      const ok = verifyEdgeChallenge({
        token: opts.challenge.token,
        expectedKind: opts.challenge.kind,
        answer: opts.challenge.answer,
        nonce: opts.challenge.nonce,
        ipKey: opts.ipKey,
        target: opts.target,
        secret: opts.challenge.secret,
        store: opts.challenge.store,
        nowMs: opts.challenge.nowMs,
      });
      if (ok) {
        challengePassed = true;
      } else {
        const prompt = issueEdgeChallenge({
          kind: opts.challenge.kind,
          ipKey: opts.ipKey,
          target: opts.target,
          secret: opts.challenge.secret,
          difficulty: opts.challenge.difficulty,
          nowMs: opts.challenge.nowMs,
        });
        c.header('retry-after', String(ipDecision.retryAfterSeconds));
        return {
          allowed: false,
          scope: 'per_ip',
          retryAfterSeconds: ipDecision.retryAfterSeconds,
          challenge: prompt,
        };
      }
    } else {
      c.header('retry-after', String(ipDecision.retryAfterSeconds));
      return {
        allowed: false,
        scope: 'per_ip',
        retryAfterSeconds: ipDecision.retryAfterSeconds,
        challenge: null,
      };
    }
  }

  const targetDecision = opts.perTarget.take(opts.target);
  if (!targetDecision.allowed) {
    if (!challengePassed) opts.perIp.refund(opts.ipKey);
    c.header('retry-after', String(targetDecision.retryAfterSeconds));
    return {
      allowed: false,
      scope: 'per_target',
      retryAfterSeconds: targetDecision.retryAfterSeconds,
      challenge: null,
    };
  }

  let shareReservationId: number | undefined;
  if (opts.perIpPerTarget) {
    const shareDecision = opts.perIpPerTarget.take(pairKey);
    if (!shareDecision.allowed) {
      if (!challengePassed) opts.perIp.refund(opts.ipKey);
      opts.perTarget.refund(opts.target);
      opts.onUntrustedProxy?.();
      c.header('retry-after', String(shareDecision.retryAfterSeconds));
      return {
        allowed: false,
        scope: 'per_ip_target_hour',
        retryAfterSeconds: shareDecision.retryAfterSeconds,
        challenge: null,
      };
    }
    shareReservationId = shareDecision.reservationId;
  }

  let refunded = false;
  return {
    allowed: true,
    challengePassed,
    // Called when a submission is never stored (422 validation error, 404 disabled page, or DB 54000 cap).
    // Always refunds the shared per-target bucket so one IP's invalid POSTs cannot starve other visitors.
    // Refunds the caller's exact hourly fair-share reservation only when not bypassing burst via challenge,
    // preventing unbounded challenge-assisted 422 loops.
    refundNotStored: () => {
      if (refunded) return;
      refunded = true;
      opts.perTarget.refund(opts.target);
      if (!challengePassed && shareReservationId !== undefined && opts.perIpPerTarget) {
        opts.perIpPerTarget.refund(pairKey, shareReservationId);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 4. HTML form errors vs application/problem+json (F10)
// ---------------------------------------------------------------------------

export function wantsJson(c: Context): boolean {
  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') || contentType.includes('+json')) return true;
  const accept = (c.req.header('accept') ?? '').toLowerCase();
  if (!accept) return false;
  const wantsHtml = accept.includes('text/html') || accept.includes('application/xhtml+xml');
  const asksJson = accept.includes('application/json') || accept.includes('application/problem+json');
  return asksJson && !wantsHtml;
}

export function renderPublicErrorPage(opts: {
  readonly title: string;
  readonly message: string;
  readonly backHref?: string | undefined;
  readonly backLabel?: string | undefined;
  readonly brand?: string | undefined;
}): string {
  const safeBack =
    opts.backHref && opts.backHref.startsWith('/') && !opts.backHref.startsWith('//') && !opts.backHref.includes('\\')
      ? `<p><a class="back" href="${escapeHtml(opts.backHref)}">${escapeHtml(opts.backLabel ?? 'Quay lại trang')}</a></p>`
      : '';
  const footer = opts.brand ? `<footer>${escapeHtml(opts.brand)}</footer>` : '';
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(opts.title)}</title>
<style>
${PUBLIC_CSS_TOKENS}
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
main { max-width: 32rem; margin: 0 auto; padding: 2.5rem 1rem 3rem; }
.card { padding: 1.25rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); }
h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
.alert { padding: 0.75rem 0.875rem; border: 1px solid var(--error-border); border-radius: 0.5rem; background: var(--error-bg); color: var(--error-fg); margin: 0 0 1rem; font-size: 0.9375rem; }
a.back { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0.625rem 1rem; border: 1px solid var(--field-border); border-radius: 0.5rem; color: var(--fg); text-decoration: none; font-weight: 600; }
a.back:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
footer { margin-top: 2rem; font-size: 0.75rem; color: var(--muted); text-align: center; }
</style>
</head>
<body>
<main>
<div class="card">
<h1>${escapeHtml(opts.title)}</h1>
<p class="alert" role="alert">${escapeHtml(opts.message)}</p>
${safeBack}
</div>
${footer}
</main>
</body>
</html>`;
}

export interface FormErrorOptions {
  readonly status?: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503 | undefined;
  readonly code?: string | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly challenge?: EdgeChallengePrompt | null | undefined;
  readonly fallbackTitle?: string | undefined;
  readonly backHref?: string | undefined;
  readonly brand?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
}

// Answers a public-page form error:
// - JSON clients (Content-Type: application/json or Accept: application/json without text/html) get
//   RFC 7807 application/problem+json (retaining `code` and `message` for existing clients).
// - Browser HTML form posts get the re-rendered HTML page (or a styled Vietnamese HTML error page) with
//   strict CSP headers, never raw JSON.
export async function formError(
  c: Context,
  page: string | (() => Promise<string | null> | string | null) | null,
  message: string,
  options: FormErrorOptions = {},
): Promise<Response> {
  const status = options.status ?? 422;
  const code = options.code ?? (status === 429 ? 'RATE_LIMITED' : status === 413 ? 'TOO_LARGE' : status === 409 ? 'CONFLICT' : status === 503 ? 'BUSY' : status >= 500 ? 'INTERNAL' : 'VALIDATION');
  const retryAfter = options.retryAfterSeconds && options.retryAfterSeconds > 0 ? String(Math.ceil(options.retryAfterSeconds)) : undefined;

  if (wantsJson(c)) {
    const body = {
      type: 'about:blank',
      title: code,
      status,
      detail: message,
      code,
      message,
      ...(options.retryAfterSeconds !== undefined ? { retryAfterSeconds: Math.ceil(options.retryAfterSeconds) } : {}),
      ...(options.challenge ? { challenge: options.challenge } : {}),
    };
    const headers: Record<string, string> = {
      'content-type': 'application/problem+json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      ...options.headers,
    };
    return new Response(JSON.stringify(body), { status, headers });
  }

  let html: string | null = null;
  if (typeof page === 'string') {
    html = page;
  } else if (typeof page === 'function') {
    html = await page();
  }
  if (!html) {
    html = renderPublicErrorPage({
      title: options.fallbackTitle ?? 'Không thể gửi yêu cầu',
      message,
      backHref: options.backHref,
      brand: options.brand,
    });
  }
  const headers: Record<string, string> = {
    ...PUBLIC_PAGE_HEADERS,
    'content-type': 'text/html; charset=utf-8',
    ...(retryAfter ? { 'retry-after': retryAfter } : {}),
    ...options.headers,
  };
  return new Response(html, { status, headers });
}

// ---------------------------------------------------------------------------
// 5. Bounded concurrency semaphore for full blob reads (F12)
// ---------------------------------------------------------------------------

export interface ConcurrencySemaphoreOptions {
  readonly maxConcurrent: number;
  readonly maxQueue?: number | undefined;
  readonly retryAfterSeconds?: number | undefined;
}

// Bounds in-flight full blob reads across the kernel so parallel requests on large images cannot
// exhaust heap memory. Permits are always released in finally and never double-released.
export class ConcurrencySemaphore {
  private readonly limit: number;
  private readonly maxQueue: number;
  private readonly retryAfterSeconds: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(options: ConcurrencySemaphoreOptions) {
    if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1) {
      throw new Error('maxConcurrent must be a positive integer');
    }
    if (options.maxQueue !== undefined && (!Number.isInteger(options.maxQueue) || options.maxQueue < 0)) {
      throw new Error('maxQueue must be a non-negative integer');
    }
    this.limit = options.maxConcurrent;
    this.maxQueue = options.maxQueue ?? 0;
    this.retryAfterSeconds = options.retryAfterSeconds ?? 2;
  }

  get maxConcurrent(): number {
    return this.limit;
  }

  get inFlight(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
    } else if (this.queue.length < this.maxQueue) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    } else {
      throw new DomainError('BUSY', 503, 'Máy chủ đang bận, hãy thử lại sau ít giây', {
        retryAfterSeconds: this.retryAfterSeconds,
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
