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
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num) || num < 0 || num > 200) {
        throw new Error(`Invalid --max-calls value "${raw}" (expected 0..200)`);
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

  return {
    baseUrl: normalizedUrl,
    orgSlug,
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
  goto(url: string, options: { waitUntil: 'networkidle' | 'domcontentloaded'; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<R>(expression: string): Promise<R>;
  screenshot(options: { path: string; fullPage: boolean }): Promise<Uint8Array>;
}

const DOM_TELEMETRY_FN_SOURCE = `((opts) => {
  const docEl = document.documentElement;
  const horizontalOverflowPx = Math.max(0, docEl.scrollWidth - docEl.clientWidth);

  const isVerticallyScrollable = (el) => {
    const style = window.getComputedStyle(el);
    const overflowY = style.overflowY;
    if (overflowY !== 'auto' && overflowY !== 'scroll') return false;
    return el.scrollHeight > el.clientHeight + 4;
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
    if (!img.complete || img.naturalWidth === 0) brokenImages += 1;
  }

  let hasUnexpectedSidebarCollapse = false;
  if (opts.isDesktop && !opts.allowSidebarCollapse) {
    const collapseCandidates = Array.from(
      document.querySelectorAll('button[aria-label*="sidebar" i], button[aria-label*="thu gọn" i]'),
    );
    for (const btn of collapseCandidates) {
      const rect = btn.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        hasUnexpectedSidebarCollapse = true;
        break;
      }
    }
  }

  return {
    horizontalOverflowPx,
    nestedVerticalScrollbars,
    clippedHeaderButtons,
    brokenImages,
    bodyTextLength: (document.body.innerText || '').length,
    hasUnexpectedSidebarCollapse,
  };
})`;

interface RawDomMetrics {
  readonly horizontalOverflowPx: number;
  readonly nestedVerticalScrollbars: number;
  readonly clippedHeaderButtons: number;
  readonly brokenImages: number;
  readonly bodyTextLength: number;
  readonly hasUnexpectedSidebarCollapse: boolean;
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

async function captureWithPlaywright(
  browser: PlaywrightBrowserLike,
  screen: ScreenSpec,
  baseUrl: string,
  orgSlug: string,
  viewport: ViewportSpec,
  theme: Theme,
  screenshotsDir: string,
  storageState?: string,
): Promise<ScreenCapture> {
  const url = buildScreenUrl(baseUrl, screen.routeTemplate, orgSlug);
  const contextOptions: {
    viewport: { width: number; height: number };
    colorScheme: Theme;
    storageState?: string;
  } = {
    viewport: { width: viewport.width, height: viewport.height },
    colorScheme: theme,
  };
  if (storageState && existsSync(storageState)) {
    contextOptions.storageState = storageState;
  }

  const context = await browser.newContext(contextOptions);
  try {
    await context.addInitScript(
      `try { localStorage.setItem('ludy-theme', ${JSON.stringify(theme)}); if (${JSON.stringify(theme)} === 'dark') { document.documentElement.classList.add('dark'); } else { document.documentElement.classList.remove('dark'); } } catch {}`,
    );
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 500));
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message.slice(0, 500));
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push(`${res.status()} ${res.url()}`.slice(0, 500));
      }
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
    await page.waitForTimeout(500);

    const evalArgs = JSON.stringify({
      allowSidebarCollapse: Boolean(screen.allowSidebarCollapse),
      isDesktop: viewport.width >= 1024,
    });
    const domMetrics = await page.evaluate<RawDomMetrics>(`${DOM_TELEMETRY_FN_SOURCE}(${evalArgs})`);

    const rawTelemetry = {
      ...domMetrics,
      consoleErrors: consoleErrors.slice(0, 100),
      pageErrors: pageErrors.slice(0, 100),
      failedRequests: failedRequests.slice(0, 100),
    };
    const checked = validateDomTelemetry(rawTelemetry);
    if (!checked.ok) {
      throw new Error(`Invalid telemetry collected for ${screen.name}: ${checked.error}`);
    }

    mkdirSync(screenshotsDir, { recursive: true });
    const fileName = `${screen.name}-${viewport.width}x${viewport.height}-${theme}.png`.replace(/[^a-z0-9._-]+/gi, '_');
    const screenshotPath = join(screenshotsDir, fileName);
    const buf = await page.screenshot({ path: screenshotPath, fullPage: true });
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
  readonly issuePayloadsCount: number;
  readonly geminiCallsUsed: number;
}

export async function runQaPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { args, clientConfig } = options;
  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true });

  const screens = resolveScreens(args.screens);
  const viewports = resolveViewports(args.viewports);
  const captures: ScreenCapture[] = [];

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
            const capture = await captureWithPlaywright(
              browser,
              screen,
              args.baseUrl,
              args.orgSlug,
              viewport,
              theme,
              screenshotsDir,
              args.storageState,
            );
            captures.push(capture);
          }
        }
      }
    } finally {
      await browser.close();
    }
  }

  const allFindings: QaFinding[] = [];
  let telemetryFailures = 0;
  let geminiCallsUsed = 0;

  for (const capture of captures) {
    const detFindings = deriveTelemetryFindings(capture);
    if (detFindings.length > 0) telemetryFailures += detFindings.length;
    allFindings.push(...detFindings);

    if (clientConfig.mode === 'dry-run') {
      const mock = buildDryRunCriticResponse(capture);
      allFindings.push(...mock.findings);
      continue;
    }

    if (geminiCallsUsed >= args.maxCalls) {
      continue;
    }

    const prompt = buildCriticPrompt({
      screen: capture.screen,
      url: capture.url,
      viewport: capture.viewport,
      theme: capture.theme,
      telemetryJson: JSON.stringify(capture.telemetry),
    });
    const response = await invokeGeminiCritic(clientConfig, prompt, capture);
    geminiCallsUsed += 1;
    allFindings.push(...response.findings);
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
    summary: `Evaluated ${captures.length} capture(s) in ${clientConfig.mode} mode (${geminiCallsUsed} model call(s)). Found P0:${countsBySeverity.P0} P1:${countsBySeverity.P1} P2:${countsBySeverity.P2} P3:${countsBySeverity.P3}.`,
    countsBySeverity,
    telemetryFailures,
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
  const payloads = buildGitHubIssuePayloads(result.report);
  maybeCreateIssues(args, result.issuesPath, payloads);
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`qa-agent failed: ${message}`);
    process.exit(1);
  });
}
