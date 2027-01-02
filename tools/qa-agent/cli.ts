#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Tier 2 Agentic QA CLI: drives Playwright (when not --dry-run) to capture screenshots and
// deterministic DOM telemetry, runs the Vertex AI / Gemini UX Critic (bounded by --max-calls),
// and writes XSS-escaped report.html, report.json, and issues.json (issue #14474).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  DOM_TELEMETRY_FN_SOURCE,
  WAIT_FOR_READY_FN_SOURCE,
  assertCaptureReady,
  detectErrorPageState,
  loadPlaywright,
  redactUrlsInText,
  stripUrlQuery,
  type PlaywrightBrowserLike,
  type RawDomMetrics,
} from './dom-helpers.ts';
import {
  buildDryRunCriticResponse,
  invokeGeminiCritic,
  resolveConfigFromEnv,
  type GeminiClientConfig,
} from './vertex-gemini.ts';
import {
  buildExplorerGitHubIssuePayloads,
  buildGitHubIssuePayloads,
  formatExplorerJsonReport,
  formatJsonReport,
  renderExplorerHtmlReport,
  renderHtmlReport,
} from './report.ts';
import { exportScenarioAsMidsceneYaml, resolveExplorerScenarios, type ExplorerScenario } from './scenarios.ts';
import {
  DEFAULT_EXPLORER_MAX_STEPS,
  MAX_EXPLORER_MAX_STEPS,
  createDryRunExplorerDriver,
  createPlaywrightExplorerDriver,
  runExplorerSuite,
  type ExplorerDecisionProvider,
  type ExplorerPageDriver,
  type ExplorerReport,
} from './explorer.ts';

export {
  DOM_TELEMETRY_FN_SOURCE,
  assertCaptureReady,
  detectErrorPageState,
  redactUrlsInText,
  stripUrlQuery,
};

export type CliMode = 'critic' | 'explore';

export interface CliArgs {
  readonly mode: CliMode;
  readonly baseUrl: string;
  readonly orgSlug: string;
  readonly locale: 'vi' | 'en';
  readonly dryRun: boolean;
  readonly outDir: string;
  readonly screens: readonly string[];
  readonly scenarios: readonly string[];
  readonly viewports: readonly string[];
  readonly themes: readonly Theme[];
  readonly model?: string;
  readonly maxCalls: number;
  readonly maxSteps: number;
  readonly allowDestructive: boolean;
  readonly exportMidsceneDir?: string;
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

function isDisposableTargetHost(rawBaseUrl: string): boolean {
  const host = new URL(rawBaseUrl).hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return true;
  }
  if (host.startsWith('beta-') || host.startsWith('staging.') || host.startsWith('staging-')) {
    return true;
  }
  return host.endsWith('.example.test') || host.endsWith('.local');
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let mode: CliMode = 'critic';
  let startIndex = 0;
  if (argv[0] === 'explore' || argv[0] === 'critic') {
    mode = argv[0];
    startIndex = 1;
  }

  let baseUrl = 'http://127.0.0.1:8080';
  let orgSlug = 'demo';
  let locale: 'vi' | 'en' = 'vi';
  let dryRun = false;
  let outDir = '.qa-agent-out';
  let screens: string[] = [];
  let scenarios: string[] = [];
  let viewports: string[] = [];
  let themes: Theme[] = [...THEMES];
  let model: string | undefined;
  let maxCalls = 18;
  let maxSteps = DEFAULT_EXPLORER_MAX_STEPS;
  let allowDestructive = false;
  let exportMidsceneDir: string | undefined;
  let storageState: string | undefined;
  let createIssues = false;
  let repo: string | undefined;
  let help = false;

  for (let i = startIndex; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--mode') {
      const rawMode = readFlagValue(argv, i, arg);
      if (rawMode !== 'critic' && rawMode !== 'explore') {
        throw new Error(`Invalid --mode "${rawMode}" (expected critic or explore)`);
      }
      mode = rawMode;
      i += 1;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--allow-destructive') {
      allowDestructive = true;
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
    } else if (arg === '--scenario' || arg === '--scenarios') {
      scenarios = splitCsv(readFlagValue(argv, i, arg));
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
    } else if (arg === '--max-steps') {
      const raw = readFlagValue(argv, i, arg);
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --max-steps value "${raw}" (expected integer 1..${MAX_EXPLORER_MAX_STEPS})`);
      }
      const num = Number.parseInt(raw, 10);
      if (num < 1 || num > MAX_EXPLORER_MAX_STEPS) {
        throw new Error(`Invalid --max-steps value "${raw}" (expected integer 1..${MAX_EXPLORER_MAX_STEPS})`);
      }
      maxSteps = num;
      i += 1;
    } else if (arg === '--export-midscene') {
      exportMidsceneDir = readFlagValue(argv, i, arg);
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
  if (allowDestructive && !isDisposableTargetHost(normalizedUrl)) {
    throw new Error(
      `--allow-destructive is forbidden against non-disposable host "${new URL(normalizedUrl).hostname}" (allowed only on localhost/loopback or beta-/staging/example.test hosts)`,
    );
  }
  if (repo !== undefined && !REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid --repo "${repo}" (expected owner/repo)`);
  }
  if (createIssues && repo === undefined) {
    throw new Error('--create-issues requires --repo <owner/repo>');
  }

  return {
    mode,
    baseUrl: normalizedUrl,
    orgSlug,
    locale,
    dryRun,
    outDir,
    screens,
    scenarios,
    viewports,
    themes,
    ...(model !== undefined ? { model } : {}),
    maxCalls,
    maxSteps,
    allowDestructive,
    ...(exportMidsceneDir !== undefined ? { exportMidsceneDir } : {}),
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
    assertAuthenticatedNavigation(url, page.url());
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

    const { bodyTextSample: _sample, hasEmptyState: _empty, ...telemetryMetrics } = domMetrics;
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

    // Capture at the original viewport size so screenshot and DOM telemetry reflect the exact same layout state.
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

export interface ExplorerPipelineOptions {
  readonly args: CliArgs;
  readonly clientConfig: GeminiClientConfig;
  readonly createDriver?: (scenario: ExplorerScenario) => Promise<ExplorerPageDriver>;
  readonly decisionProvider?: ExplorerDecisionProvider;
}

export interface ExplorerPipelineResult {
  readonly report: ExplorerReport;
  readonly htmlPath: string;
  readonly jsonPath: string;
  readonly issuesPath: string;
  readonly exportedMidscenePaths: readonly string[];
  readonly issuePayloads: ReturnType<typeof buildExplorerGitHubIssuePayloads>;
  readonly issuePayloadsCount: number;
}

export async function runExplorerPipeline(options: ExplorerPipelineOptions): Promise<ExplorerPipelineResult> {
  const { args, clientConfig } = options;
  if (!args.dryRun && !options.createDriver && args.storageState !== undefined && !existsSync(args.storageState)) {
    throw new Error(`--storage-state file does not exist: ${args.storageState}`);
  }

  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true });

  const scenarios = resolveExplorerScenarios(args.scenarios);
  const exportedMidscenePaths: string[] = [];
  if (args.exportMidsceneDir !== undefined) {
    const midsceneDir = resolve(args.exportMidsceneDir);
    mkdirSync(midsceneDir, { recursive: true });
    for (const scenario of scenarios) {
      const yaml = exportScenarioAsMidsceneYaml(scenario, {
        baseUrl: args.baseUrl,
        orgSlug: args.orgSlug,
      });
      const filePath = join(midsceneDir, `${scenario.id}.midscene.yaml`);
      writeFileSync(filePath, yaml, 'utf8');
      exportedMidscenePaths.push(filePath);
    }
  }

  const browserRef: { current: PlaywrightBrowserLike | null } = { current: null };
  const screenshotsDir = join(outDir, 'explorer-screenshots');
  const createDriver =
    options.createDriver ??
    (args.dryRun
      ? async (scenario: ExplorerScenario): Promise<ExplorerPageDriver> =>
          createDryRunExplorerDriver(scenario, args.baseUrl, args.orgSlug)
      : async (scenario: ExplorerScenario): Promise<ExplorerPageDriver> => {
          if (!browserRef.current) {
            const pw = loadPlaywright();
            browserRef.current = await pw.chromium.launch({ headless: true });
          }
          return createPlaywrightExplorerDriver({
            browser: browserRef.current,
            scenario,
            baseUrl: args.baseUrl,
            orgSlug: args.orgSlug,
            locale: args.locale,
            screenshotsDir,
            allowDestructive: args.allowDestructive,
            ...(args.storageState !== undefined ? { storageState: args.storageState } : {}),
          });
        });

  let report: ExplorerReport;
  try {
    report = await runExplorerSuite({
      scenarios,
      baseUrl: args.baseUrl,
      orgSlug: args.orgSlug,
      maxSteps: args.maxSteps,
      maxCalls: args.maxCalls,
      allowDestructive: args.allowDestructive,
      clientConfig,
      createDriver,
      ...(options.decisionProvider !== undefined ? { decisionProvider: options.decisionProvider } : {}),
    });
  } finally {
    if (browserRef.current) {
      await browserRef.current.close();
    }
  }

  const htmlPath = join(outDir, 'explorer-report.html');
  const jsonPath = join(outDir, 'explorer-report.json');
  const issuesPath = join(outDir, 'explorer-issues.json');
  const issuePayloads = buildExplorerGitHubIssuePayloads(report);

  writeFileSync(htmlPath, renderExplorerHtmlReport(report), 'utf8');
  writeFileSync(jsonPath, formatExplorerJsonReport(report), 'utf8');
  writeFileSync(issuesPath, `${JSON.stringify(issuePayloads, null, 2)}\n`, 'utf8');

  return {
    report,
    htmlPath,
    jsonPath,
    issuesPath,
    exportedMidscenePaths,
    issuePayloads,
    issuePayloadsCount: issuePayloads.length,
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
      'Usage: node tools/qa-agent/cli.ts [critic|explore] [options]',
      '',
      'Modes:',
      '  critic (default)        Tier 2 Gemini Vision UX Critic sweep across screens',
      '  explore                 Tier 3 Gemini Computer Use Exploratory QA Runner',
      '',
      'Options:',
      '  --mode <critic|explore> Explicit mode selector (alternative to positional subcommand)',
      '  --base-url <url>        Target Ludy URL (default: http://127.0.0.1:8080)',
      '  --org-slug <slug>       Organization slug replacing {slug} (default: demo)',
      '  --locale <vi|en>        UI locale for captures and wrapping checks (default: vi)',
      '  --dry-run               Offline mode (no network, no Playwright, no GCP credentials)',
      '  --out-dir <path>        Output directory for HTML, JSON, and issues reports',
      '  --screens <csv>         [critic] Filter default screen names or custom paths starting with "/"',
      '  --scenario <id|all>     [explore] Scenario IDs (comma-separated) or "all" (default: all)',
      '  --max-steps <n>         [explore] Hard per-scenario step cap (1..30, default: 12)',
      '  --allow-destructive     [explore] Allow destructive/payment clicks (disposable staging only)',
      '  --export-midscene <dir> [explore] Export selected scenarios as Midscene.js YAML files',
      '  --viewports <csv>       [critic] Filter viewports: desktop,laptop,mobile',
      '  --themes <csv>          [critic] Filter themes: light,dark',
      '  --model <id>            Model ID override (defaults to GEMINI_MODEL env var)',
      '  --max-calls <n>         Per-run live Gemini call cap (default: 18, max: 200)',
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
  if (args.mode === 'explore') {
    const result = await runExplorerPipeline({ args, clientConfig });
    console.log(result.report.summary);
    console.log(`Explorer HTML report: ${result.htmlPath}`);
    console.log(`Explorer JSON report: ${result.jsonPath}`);
    if (result.exportedMidscenePaths.length > 0) {
      console.log(`Exported Midscene YAML: ${result.exportedMidscenePaths.join(', ')}`);
    }
    maybeCreateIssues(args, result.issuesPath, result.issuePayloads);
    if (result.report.scenarios.some((s) => s.status !== 'pass')) {
      process.exitCode = 1;
    }
    return;
  }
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
