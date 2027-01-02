#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Tier 2 Agentic QA CLI: drives Playwright (when not --dry-run) to capture screenshots and
// deterministic DOM telemetry, runs the Vertex AI / Gemini UX Critic (bounded by --max-calls),
// and writes XSS-escaped report.html, report.json, and issues.json (issue #14474).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_SCREENS,
  THEMES,
  VIEWPORTS,
  buildCriticPrompt,
  type ScreenSpec,
  type Theme,
  type ViewportSpec,
} from './rubric.ts';
import {
  countBySeverity,
  deduplicateAndSortFindings,
  deriveTelemetryFindings,
  validateDomTelemetry,
  type DomTelemetry,
  type QaFinding,
  type QaReport,
  type ScreenCapture,
} from './schema.ts';
import {
  buildDryRunCriticResponse,
  invokeGeminiCritic,
  resolveConfigFromEnv,
  type GeminiClientConfig,
} from './vertex-gemini.ts';
import { buildGitHubIssuePayloads, formatJsonReport, renderHtmlReport } from './report.ts';

export interface CliArgs {
  readonly baseUrl: string;
  readonly orgSlug: string;
  readonly locale: 'vi' | 'en';
  readonly dryRun: boolean;
  readonly outDir: string;
  readonly screens: readonly string[];
  readonly viewports: readonly string[];
  readonly themes: readonly Theme[];
  readonly model?: string;
  readonly maxCalls: number;
  readonly storageState?: string;
  readonly createIssues: boolean;
  readonly repo?: string;
  readonly help: boolean;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const REPO_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

function readFlagValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

function validateBaseUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported --base-url protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('--base-url must not include embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('--base-url must not include query parameters or a hash fragment');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let baseUrl = 'http://127.0.0.1:3000';
  let orgSlug = 'demo';
  let locale: 'vi' | 'en' = 'vi';
  let dryRun = false;
  let outDir = '.qa-agent-out';
  let screens: string[] = [];
  let viewports: string[] = [];
  let themes: Theme[] = [...THEMES];
  let model: string | undefined;
  let maxCalls = 18;
  let storageState: string | undefined;
  let createIssues = false;
  let repo: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--create-issues') {
      createIssues = true;
    } else if (arg === '--base-url') {
      baseUrl = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--org-slug') {
      orgSlug = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--locale') {
      const rawLocale = readFlagValue(argv, i, arg);
      if (rawLocale !== 'vi' && rawLocale !== 'en') {
        throw new Error(`Invalid --locale "${rawLocale}" (expected vi or en)`);
      }
      locale = rawLocale;
      i += 1;
    } else if (arg === '--out-dir') {
      outDir = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--screens') {
      screens = splitCsv(readFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === '--viewports') {
      viewports = splitCsv(readFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === '--themes') {
      const parsedThemes = splitCsv(readFlagValue(argv, i, arg));
      if (parsedThemes.length === 0) throw new Error('--themes cannot be empty');
      const nextThemes: Theme[] = [];
      for (const theme of parsedThemes) {
        if (theme !== 'light' && theme !== 'dark') {
          throw new Error(`Invalid theme "${theme}" (expected light or dark)`);
        }
        nextThemes.push(theme);
      }
      themes = nextThemes;
      i += 1;
    } else if (arg === '--model') {
      model = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--max-calls') {
      const raw = readFlagValue(argv, i, arg);
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --max-calls value "${raw}" (expected integer 0..200)`);
      }
      const num = Number.parseInt(raw, 10);
      if (num < 0 || num > 200) {
        throw new Error(`Invalid --max-calls value "${raw}" (expected integer 0..200)`);
      }
      maxCalls = num;
      i += 1;
    } else if (arg === '--storage-state') {
      storageState = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === '--repo') {
      repo = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg !== undefined) {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  const normalizedUrl = validateBaseUrl(baseUrl);
  if (!SLUG_PATTERN.test(orgSlug)) {
    throw new Error(`Invalid --org-slug "${orgSlug}"`);
  }
  if (repo !== undefined && !REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid --repo "${repo}" (expected owner/repo)`);
  }
  if (createIssues && repo === undefined) {
    throw new Error('--create-issues requires --repo <owner/repo>');
  }

  return {
    baseUrl: normalizedUrl,
    orgSlug,
    locale,
    dryRun,
    outDir,
    screens,
    viewports,
    themes,
    ...(model !== undefined ? { model } : {}),
    maxCalls,
    ...(storageState !== undefined ? { storageState } : {}),
    createIssues,
    ...(repo !== undefined ? { repo } : {}),
    help,
  };
}

export function resolveScreens(selected: readonly string[]): ScreenSpec[] {
  if (selected.length === 0) {
    return [...DEFAULT_SCREENS];
  }
  const byName = new Map(DEFAULT_SCREENS.map((s) => [s.name, s]));
  const out: ScreenSpec[] = [];
  for (const item of selected) {
    const known = byName.get(item);
    if (known) {
      out.push(known);
    } else if (item.startsWith('/')) {
      const name = item
        .replace(/^\/+/, '')
        .replace(/[^a-z0-9/_-]+/gi, '-')
        .replaceAll('/', '-')
        .slice(0, 80) || 'root';
      out.push({ name, routeTemplate: item });
    } else {
      throw new Error(`Unknown screen "${item}". Pass a default screen name or a path starting with "/".`);
    }
  }
  return out;
}

export function resolveViewports(selected: readonly string[]): ViewportSpec[] {
  if (selected.length === 0) {
    return [...VIEWPORTS];
  }
  const byName = new Map(VIEWPORTS.map((v) => [v.name, v]));
  return selected.map((name) => {
    const match = byName.get(name);
    if (!match) {
      throw new Error(`Unknown viewport "${name}" (expected desktop, laptop, or mobile)`);
    }
    return match;
  });
}

function buildScreenUrl(baseUrl: string, routeTemplate: string, orgSlug: string): string {
  const path = routeTemplate.replaceAll('{slug}', encodeURIComponent(orgSlug));
  return `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
}

export function createDryRunCapture(
  screen: ScreenSpec,
  baseUrl: string,
  orgSlug: string,
  viewport: ViewportSpec,
  theme: Theme,
): ScreenCapture {
  const telemetry: DomTelemetry = {
    horizontalOverflowPx: 0,
    nestedVerticalScrollbars: 0,
    clippedHeaderButtons: 0,
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    brokenImages: 0,
    bodyTextLength: 420,
    hasUnexpectedSidebarCollapse: false,
  };
  return {
    screen: screen.name,
    url: buildScreenUrl(baseUrl, screen.routeTemplate, orgSlug),
    viewport,
    theme,
    telemetry,
    capturedAt: new Date().toISOString(),
  };
}

interface PlaywrightBrowserLike {
  newContext(options: {
    viewport: { width: number; height: number };
    colorScheme: Theme;
    locale: string;
    storageState?: string;
  }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  addInitScript(script: string): Promise<void>;
  close(): Promise<void>;
}

interface PlaywrightPageLike {
  on(event: 'console', handler: (msg: { type(): string; text(): string }) => void): void;
  on(event: 'pageerror', handler: (err: Error) => void): void;
  on(event: 'response', handler: (res: { status(): number; url(): string }) => void): void;
  on(event: 'requestfailed', handler: (req: { url(): string; failure(): { errorText?: string } | null }) => void): void;
  url(): string;
  goto(url: string, options: { waitUntil: 'networkidle' | 'domcontentloaded'; timeout: number }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<R>(expression: string): Promise<R>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<Uint8Array>;
}

export function stripUrlQuery(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return parsed.protocol;
  } catch {
    return rawUrl.split('?')[0]?.split('#')[0] ?? rawUrl;
  }
}

export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => stripUrlQuery(match));
}

const AUTH_REDIRECT_PREFIXES = ['/login', '/mfa', '/onboarding'] as const;

function normalizePathname(pathname: string): string {
  const collapsed = pathname.replace(/\/+$/, '');
  return collapsed || '/';
}

export function assertAuthenticatedNavigation(requestedUrl: string, finalUrl: string): void {
  const req = new URL(requestedUrl);
  const fin = new URL(finalUrl);
  if (fin.origin !== req.origin) {
    throw new Error(
      `Session redirected cross-origin from ${req.origin}${req.pathname} to ${fin.origin}${fin.pathname} (possible OAuth login redirect; check --storage-state)`,
    );
  }
  const reqPath = normalizePathname(req.pathname);
  const finPath = normalizePathname(fin.pathname);
  for (const prefix of AUTH_REDIRECT_PREFIXES) {
    const reqOnPrefix = reqPath === prefix || reqPath.startsWith(`${prefix}/`);
    const finOnPrefix = finPath === prefix || finPath.startsWith(`${prefix}/`);
    if (!reqOnPrefix && finOnPrefix) {
      throw new Error(`Session redirected from ${reqPath} to ${finPath} (check --storage-state)`);
    }
  }
  if (finPath !== reqPath) {
    throw new Error(`Unexpected redirect from ${reqPath} to ${finPath} (module may be disabled or route unavailable)`);
  }
}

export function assertCaptureReady(state: { readonly ready: boolean; readonly textLen: number }, screenName: string): void {
  if (!state.ready) {
    throw new Error(`Screen "${screenName}" did not become ready within 15s (stuck loading, pending bar, or aria-busy)`);
  }
}

const NOT_MEMBER_PATTERNS = [
  /bạn không thuộc tổ chức này/i,
  /not a member of this organization/i,
  /không có quyền truy cập tổ chức/i,
] as const;

const NOT_FOUND_PATTERNS = [
  /không tìm thấy trang/i,
  /page not found/i,
  /\b404\b.*not found/i,
] as const;

export function detectErrorPageState(bodyText: string): string | null {
  for (const re of NOT_MEMBER_PATTERNS) {
    if (re.test(bodyText)) return 'not-member';
  }
  for (const re of NOT_FOUND_PATTERNS) {
    if (re.test(bodyText)) return 'not-found';
  }
  return null;
}

export const DOM_TELEMETRY_FN_SOURCE = `((opts) => {
  const docEl = document.documentElement;
  let horizontalOverflowPx = Math.max(0, docEl.scrollWidth - docEl.clientWidth);

  const shellScroller = document.querySelector('[data-app-shell-scroller]');
  const mainContent = document.querySelector('#main-content') || shellScroller;
  const clipContainer = shellScroller || mainContent;
  const xScrollCache = new Map();
  const hasHorizontalScrollAncestor = (el, stopAt) => {
    let cur = el.parentElement;
    while (cur && cur !== stopAt && cur !== document.body) {
      let cached = xScrollCache.get(cur);
      if (cached === undefined) {
        const ox = window.getComputedStyle(cur).overflowX;
        cached = ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip';
        xScrollCache.set(cur, cached);
      }
      if (cached) return true;
      cur = cur.parentElement;
    }
    return false;
  };
  if (clipContainer) {
    horizontalOverflowPx = Math.max(horizontalOverflowPx, clipContainer.scrollWidth - clipContainer.clientWidth);
    const cRect = clipContainer.getBoundingClientRect();
    if (cRect.width > 0) {
      const descendants = Array.from(clipContainer.querySelectorAll('*'));
      for (const el of descendants) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const delta = rect.right - cRect.right;
        if (delta > 2 && !hasHorizontalScrollAncestor(el, clipContainer)) {
          horizontalOverflowPx = Math.max(horizontalOverflowPx, delta);
        }
      }
    }
  }

  const scrollerScrollHeight = shellScroller ? shellScroller.scrollHeight : docEl.scrollHeight;
  const scrollerClientHeight = shellScroller ? shellScroller.clientHeight : docEl.clientHeight;

  const scrollCache = new Map();
  const isVerticallyScrollable = (el) => {
    const cached = scrollCache.get(el);
    if (cached !== undefined) return cached;
    const style = window.getComputedStyle(el);
    const overflowY = style.overflowY;
    const scrollable = (overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4;
    scrollCache.set(el, scrollable);
    return scrollable;
  };

  let nestedVerticalScrollbars = 0;
  const allEls = Array.from(document.querySelectorAll('*'));
  for (const el of allEls) {
    if (el === docEl || el === document.body) continue;
    if (!isVerticallyScrollable(el)) continue;
    let parent = el.parentElement;
    while (parent && parent !== document.body) {
      if (isVerticallyScrollable(parent)) {
        nestedVerticalScrollbars += 1;
        break;
      }
      parent = parent.parentElement;
    }
  }

  let clippedHeaderButtons = 0;
  const headers = Array.from(document.querySelectorAll('header, [role="banner"]'));
  for (const header of headers) {
    const hRect = header.getBoundingClientRect();
    if (hRect.width <= 0 || hRect.height <= 0) continue;
    const controls = Array.from(header.querySelectorAll('button, a'));
    for (const control of controls) {
      const cRect = control.getBoundingClientRect();
      if (cRect.width <= 0 || cRect.height <= 0) continue;
      if (cRect.right > hRect.right + 2 || cRect.bottom > hRect.bottom + 2) {
        clippedHeaderButtons += 1;
      }
    }
  }

  const imgs = Array.from(document.querySelectorAll('img'));
  let brokenImages = 0;
  for (const img of imgs) {
    if (img.complete && img.naturalWidth === 0) brokenImages += 1;
  }

  let hasUnexpectedSidebarCollapse = false;
  if (opts.isDesktop && !opts.allowSidebarCollapse) {
    const collapseCandidates = Array.from(
      document.querySelectorAll(
        'button[aria-label*="sidebar" i]:not([data-testid="sidebar-toggle-btn"]), button[aria-label*="thanh bên" i]:not([data-testid="sidebar-toggle-btn"])',
      ),
    );
    for (const btn of collapseCandidates) {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        hasUnexpectedSidebarCollapse = true;
        break;
      }
    }
  }

  const bodyText = document.body.innerText || '';
  return {
    horizontalOverflowPx,
    nestedVerticalScrollbars,
    clippedHeaderButtons,
    brokenImages,
    bodyTextLength: bodyText.length,
    bodyTextSample: bodyText.slice(0, 2000),
    hasUnexpectedSidebarCollapse,
    scrollerScrollHeight,
    scrollerClientHeight,
  };
})`;

interface RawDomMetrics {
  readonly horizontalOverflowPx: number;
  readonly nestedVerticalScrollbars: number;
  readonly clippedHeaderButtons: number;
  readonly brokenImages: number;
  readonly bodyTextLength: number;
  readonly bodyTextSample: string;
  readonly hasUnexpectedSidebarCollapse: boolean;
  readonly scrollerScrollHeight: number;
  readonly scrollerClientHeight: number;
}

interface PlaywrightModuleLike {
  chromium: {
    launch(options: { headless: boolean }): Promise<PlaywrightBrowserLike>;
  };
}

function loadPlaywright(): PlaywrightModuleLike {
  try {
    const reqFromE2e = createRequire(new URL('../../e2e/package.json', import.meta.url));
    return reqFromE2e('@playwright/test') as PlaywrightModuleLike;
  } catch {
    const reqLocal = createRequire(import.meta.url);
    return reqLocal('playwright') as PlaywrightModuleLike;
  }
}

const MAX_EXPANDED_CAPTURE_HEIGHT = 4800;

const WAIT_FOR_READY_FN_SOURCE = `((timeoutMs) => new Promise((resolve) => {
  const started = Date.now();
  const check = () => {
    const main = document.querySelector('#main-content') || document.querySelector('main');
    const pendingBar = document.querySelector('[data-testid="route-pending-bar"]');
    const busy = document.querySelector('[aria-busy="true"]');
    const textLen = (document.body && document.body.innerText ? document.body.innerText.trim().length : 0);
    if ((main && !pendingBar && !busy && textLen >= 20) || Date.now() - started >= timeoutMs) {
      resolve({ ready: Boolean(main && !pendingBar && !busy), textLen });
      return;
    }
    setTimeout(check, 200);
  };
  check();
}))`;

export function orderCapturesForCritic(captures: readonly ScreenCapture[]): ScreenCapture[] {
  const byScreen = new Map<string, ScreenCapture[]>();
  for (const capture of captures) {
    const list = byScreen.get(capture.screen) ?? [];
    list.push(capture);
    byScreen.set(capture.screen, list);
  }
  const ordered: ScreenCapture[] = [];
  let round = 0;
  while (true) {
    let added = false;
    for (const list of byScreen.values()) {
      const item = list[round];
      if (item) {
        ordered.push(item);
        added = true;
      }
    }
    if (!added) break;
    round += 1;
  }
  return ordered;
}

async function captureWithPlaywright(
  browser: PlaywrightBrowserLike,
  screen: ScreenSpec,
  baseUrl: string,
  orgSlug: string,
  locale: 'vi' | 'en',
  viewport: ViewportSpec,
  theme: Theme,
  screenshotsDir: string,
  storageState?: string,
): Promise<ScreenCapture> {
  const url = buildScreenUrl(baseUrl, screen.routeTemplate, orgSlug);
  const contextOptions: {
    viewport: { width: number; height: number };
    colorScheme: Theme;
    locale: string;
    storageState?: string;
  } = {
    viewport: { width: viewport.width, height: viewport.height },
    colorScheme: theme,
    locale: locale === 'vi' ? 'vi-VN' : 'en-GB',
  };
  if (storageState !== undefined) {
    contextOptions.storageState = storageState;
  }

  const context = await browser.newContext(contextOptions);
  try {
    const themeJson = JSON.stringify(theme);
    const localeJson = JSON.stringify(locale);
    await context.addInitScript(
      `try { localStorage.setItem('ludy-theme', ${themeJson}); localStorage.setItem('ludy-locale', ${localeJson}); const apply = () => { if (!document.documentElement) return; if (${themeJson} === 'dark') { document.documentElement.classList.add('dark'); } else { document.documentElement.classList.remove('dark'); } }; if (document.documentElement) apply(); else document.addEventListener('DOMContentLoaded', apply, { once: true }); } catch {}`,
    );
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error' && consoleErrors.length < 100) {
        const cleaned = redactUrlsInText(msg.text()).trim() || '(empty console error)';
        consoleErrors.push(cleaned.slice(0, 500));
      }
    });
    page.on('pageerror', (err) => {
      if (pageErrors.length < 100) {
        const raw = err.message.trim() || err.name.trim() || '(empty page error)';
        pageErrors.push(redactUrlsInText(raw).slice(0, 500));
      }
    });
    page.on('response', (res) => {
      if (res.status() >= 400 && failedRequests.length < 100) {
        failedRequests.push(`${res.status()} ${stripUrlQuery(res.url())}`.slice(0, 500));
      }
    });
    page.on('requestfailed', (req) => {
      const reason = req.failure()?.errorText ?? 'request failed';
      if (reason.includes('ERR_ABORTED') || reason.includes('NS_BINDING_ABORTED')) return;
      if (failedRequests.length < 100) {
        failedRequests.push(`FAILED(${reason}) ${stripUrlQuery(req.url())}`.slice(0, 500));
      }
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const readyState = await page.evaluate<{ ready: boolean; textLen: number }>(`${WAIT_FOR_READY_FN_SOURCE}(15000)`);
    assertCaptureReady(readyState, screen.name);
    await page.waitForTimeout(250);

    assertAuthenticatedNavigation(url, page.url());

    const evalArgs = JSON.stringify({
      allowSidebarCollapse: Boolean(screen.allowSidebarCollapse),
      isDesktop: viewport.width >= 1024,
    });
    const domMetrics = await page.evaluate<RawDomMetrics>(`${DOM_TELEMETRY_FN_SOURCE}(${evalArgs})`);
    if (domMetrics.bodyTextLength < 20) {
      throw new Error(`Rendered page appears blank or near-empty (${domMetrics.bodyTextLength} chars) for ${screen.name}`);
    }
    const errorPageState = detectErrorPageState(domMetrics.bodyTextSample);
    if (errorPageState !== null) {
      throw new Error(`Rendered page for ${screen.name} is an error state (${errorPageState})`);
    }

    const { scrollerScrollHeight, scrollerClientHeight, bodyTextSample: _sample, ...telemetryMetrics } = domMetrics;
    const rawTelemetry = {
      ...telemetryMetrics,
      consoleErrors,
      pageErrors,
      failedRequests,
    };
    const checked = validateDomTelemetry(rawTelemetry);
    if (!checked.ok) {
      throw new Error(`Invalid telemetry collected for ${screen.name}: ${checked.error}`);
    }

    // Expand viewport height to capture below-the-fold content inside the clipped desktop app-shell scroller.
    if (viewport.width >= 768 && scrollerScrollHeight > scrollerClientHeight + 4) {
      const targetHeight = Math.min(scrollerScrollHeight + 80, MAX_EXPANDED_CAPTURE_HEIGHT);
      if (targetHeight > viewport.height) {
        await page.setViewportSize({ width: viewport.width, height: targetHeight });
        await page.waitForTimeout(150);
      }
    }

    mkdirSync(screenshotsDir, { recursive: true });
    const fileName = `${screen.name}-${viewport.width}x${viewport.height}-${theme}.png`.replace(/[^a-z0-9._-]+/gi, '_');
    const screenshotPath = join(screenshotsDir, fileName);
    const buf = await page.screenshot({ path: screenshotPath, fullPage: true });
    assertAuthenticatedNavigation(url, page.url());
    return {
      screen: screen.name,
      url,
      viewport,
      theme,
      screenshotPath,
      screenshotBase64: Buffer.from(buf).toString('base64'),
      telemetry: checked.data,
      capturedAt: new Date().toISOString(),
    };
  } finally {
    await context.close();
  }
}

export interface PipelineOptions {
  readonly args: CliArgs;
  readonly clientConfig: GeminiClientConfig;
  readonly preCaptured?: readonly ScreenCapture[];
}

export interface PipelineResult {
  readonly report: QaReport;
  readonly htmlPath: string;
  readonly jsonPath: string;
  readonly issuesPath: string;
  readonly issuePayloads: ReturnType<typeof buildGitHubIssuePayloads>;
  readonly issuePayloadsCount: number;
  readonly geminiCallsUsed: number;
}

export async function runQaPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { args, clientConfig } = options;
  if (!args.dryRun && !options.preCaptured && args.storageState !== undefined && !existsSync(args.storageState)) {
    throw new Error(`--storage-state file does not exist: ${args.storageState}`);
  }

  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true });

  const screens = resolveScreens(args.screens);
  const viewports = resolveViewports(args.viewports);
  const captures: ScreenCapture[] = [];
  const captureErrors: string[] = [];

  if (options.preCaptured) {
    captures.push(...options.preCaptured);
  } else if (args.dryRun) {
    for (const screen of screens) {
      for (const viewport of viewports) {
        for (const theme of args.themes) {
          captures.push(createDryRunCapture(screen, args.baseUrl, args.orgSlug, viewport, theme));
        }
      }
    }
  } else {
    const pw = loadPlaywright();
    const browser = await pw.chromium.launch({ headless: true });
    const screenshotsDir = join(outDir, 'screenshots');
    try {
      for (const screen of screens) {
        for (const viewport of viewports) {
          for (const theme of args.themes) {
            try {
              const capture = await captureWithPlaywright(
                browser,
                screen,
                args.baseUrl,
                args.orgSlug,
                args.locale,
                viewport,
                theme,
                screenshotsDir,
                args.storageState,
              );
              captures.push(capture);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              captureErrors.push(
                `${screen.name} (${viewport.width}x${viewport.height}, ${theme}): ${redactUrlsInText(msg)}`.slice(0, 1000),
              );
            }
          }
        }
      }
    } finally {
      await browser.close();
    }
  }

  const allFindings: QaFinding[] = [];
  const criticErrors: string[] = [];
  let telemetryFailures = 0;
  let geminiCallsUsed = 0;
  let criticReviewed = 0;
  let criticSkippedDueToCap = 0;

  for (const capture of orderCapturesForCritic(captures)) {
    const viewportLabel = `${capture.viewport.width}x${capture.viewport.height}`;
    const detFindings = deriveTelemetryFindings(capture);
    if (detFindings.length > 0) telemetryFailures += detFindings.length;
    allFindings.push(...detFindings);

    if (clientConfig.mode === 'dry-run') {
      const mock = buildDryRunCriticResponse(capture);
      allFindings.push(...mock.findings);
      criticReviewed += 1;
      continue;
    }

    const remainingAttempts = args.maxCalls - geminiCallsUsed;
    if (remainingAttempts <= 0) {
      criticSkippedDueToCap += 1;
      continue;
    }

    const prompt = buildCriticPrompt({
      screen: capture.screen,
      url: capture.url,
      viewport: capture.viewport,
      theme: capture.theme,
      telemetryJson: JSON.stringify(capture.telemetry),
    });

    try {
      const response = await invokeGeminiCritic(
        {
          ...clientConfig,
          maxAttempts: Math.min(2, remainingAttempts),
          onAttempt: () => {
            geminiCallsUsed += 1;
            clientConfig.onAttempt?.();
          },
        },
        prompt,
        capture,
      );
      criticReviewed += 1;
      // Always attribute findings to the real capture metadata, never model-supplied labels.
      for (const finding of response.findings) {
        allFindings.push({
          ...finding,
          screen: capture.screen,
          viewport: viewportLabel,
          theme: capture.theme,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      criticErrors.push(`${capture.screen} (${viewportLabel}, ${capture.theme}): ${msg}`.slice(0, 1000));
    }
  }

  const findings = deduplicateAndSortFindings(allFindings);
  const countsBySeverity = countBySeverity(findings);
  const report: QaReport = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    baseUrl: args.baseUrl,
    mode: clientConfig.mode,
    model: clientConfig.model,
    captures,
    findings,
    summary:
      `Evaluated ${captures.length} capture(s) [locale=${args.locale}] in ${clientConfig.mode} mode ` +
      `(${criticReviewed} AI reviewed, ${criticSkippedDueToCap} skipped due to --max-calls=${args.maxCalls}, ` +
      `${geminiCallsUsed} HTTP attempt(s), ${captureErrors.length} capture error(s), ${criticErrors.length} critic error(s)). ` +
      `Found P0:${countsBySeverity.P0} P1:${countsBySeverity.P1} P2:${countsBySeverity.P2} P3:${countsBySeverity.P3}.`,
    countsBySeverity,
    telemetryFailures,
    criticReviewed,
    criticSkippedDueToCap,
    captureErrors,
    criticErrors,
  };

  const htmlPath = join(outDir, 'report.html');
  const jsonPath = join(outDir, 'report.json');
  const issuesPath = join(outDir, 'issues.json');
  const issuePayloads = buildGitHubIssuePayloads(report);

  writeFileSync(htmlPath, renderHtmlReport(report), 'utf8');
  writeFileSync(jsonPath, formatJsonReport(report), 'utf8');
  writeFileSync(issuesPath, `${JSON.stringify(issuePayloads, null, 2)}\n`, 'utf8');

  return {
    report,
    htmlPath,
    jsonPath,
    issuesPath,
    issuePayloads,
    issuePayloadsCount: issuePayloads.length,
    geminiCallsUsed,
  };
}

function maybeCreateIssues(args: CliArgs, issuesPath: string, payloads: ReturnType<typeof buildGitHubIssuePayloads>): void {
  if (!args.createIssues) {
    console.log(`Dry-run issue plan (${payloads.length} payload(s)) written to ${issuesPath}. Pass --create-issues --repo <owner/repo> to post.`);
    return;
  }
  if (!args.repo) {
    console.log(`Refusing to post issues without --repo <owner/repo>. Payloads written to ${issuesPath}.`);
    return;
  }
  if (payloads.length === 0) {
    console.log('No eligible findings to post.');
    return;
  }
  const existingLabelsRaw = execFileSync(
    'gh',
    ['label', 'list', '--repo', args.repo, '--limit', '200', '--json', 'name'],
    { encoding: 'utf8' },
  );
  const existingLabels = new Set(
    (JSON.parse(existingLabelsRaw) as { name: string }[]).map((entry) => entry.name),
  );
  const requiredLabels = new Set(payloads.flatMap((p) => p.labels));
  const missingLabels = [...requiredLabels].filter((label) => !existingLabels.has(label));
  if (missingLabels.length > 0) {
    throw new Error(
      `Missing required label(s) in ${args.repo}: ${missingLabels.join(', ')}. Create them first with gh label create. Payloads remain at ${issuesPath}.`,
    );
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'ludy-qa-issues-'));
  try {
    for (let i = 0; i < payloads.length; i += 1) {
      const payload = payloads[i];
      if (!payload) continue;
      const bodyFile = join(tmpDir, `issue-${i}.md`);
      writeFileSync(bodyFile, payload.body, 'utf8');
      const ghArgs = ['issue', 'create', '--repo', args.repo, '--title', payload.title, '--body-file', bodyFile];
      for (const label of payload.labels) {
        ghArgs.push('--label', label);
      }
      execFileSync('gh', ghArgs, { stdio: 'inherit' });
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function printHelp(): void {
  console.log(
    [
      'Usage: node tools/qa-agent/cli.ts [options]',
      '',
      'Options:',
      '  --base-url <url>        Target Ludy URL (default: http://127.0.0.1:3000)',
      '  --org-slug <slug>       Organization slug replacing {slug} (default: demo)',
      '  --locale <vi|en>        UI locale for captures and wrapping checks (default: vi)',
      '  --dry-run               Offline mode (no network, no Playwright, no GCP credentials)',
      '  --out-dir <path>        Output directory for report.html, report.json, issues.json',
      '  --screens <csv>         Filter default screen names or custom paths starting with "/"',
      '  --viewports <csv>       Filter viewports: desktop,laptop,mobile',
      '  --themes <csv>          Filter themes: light,dark',
      '  --model <id>            Model ID override (defaults to GEMINI_MODEL env var)',
      '  --max-calls <n>         Per-run live Gemini call cap (default: 18)',
      '  --storage-state <path>  Optional Playwright storageState JSON path for staging auth',
      '  --create-issues         Post GitHub issues for eligible findings (requires --repo)',
      '  --repo <owner/repo>     Target GitHub repository when using --create-issues',
      '  --help                  Show this help message',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const clientConfig = resolveConfigFromEnv(process.env, {
    dryRun: args.dryRun,
    ...(args.model !== undefined ? { modelOverride: args.model } : {}),
  });
  const result = await runQaPipeline({ args, clientConfig });
  console.log(result.report.summary);
  console.log(`HTML report: ${result.htmlPath}`);
  console.log(`JSON report: ${result.jsonPath}`);
  maybeCreateIssues(args, result.issuesPath, result.issuePayloads);
  if (result.report.captureErrors.length > 0 || result.report.criticErrors.length > 0) {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`qa-agent failed: ${message}`);
    process.exit(1);
  });
}
