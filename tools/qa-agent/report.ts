// SPDX-License-Identifier: AGPL-3.0-only
// Standalone XSS-safe HTML report generator, JSON report formatter, and optional
// GitHub issue payload builder for Ludy QA Agent (issue #14474).
import type { QaFinding, QaReport, Severity } from './schema.ts';
import type { ExplorerReport, ExplorerScenarioResult, ExplorerStepTrace } from './explorer.ts';

export interface GitHubIssuePayload {
  readonly title: string;
  readonly labels: readonly string[];
  readonly body: string;
}

const SEVERITY_ORDER: readonly Severity[] = ['P0', 'P1', 'P2', 'P3'];
const BASE64_PNG_PATTERN = /^[A-Za-z0-9+/=\s]+$/;

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('`', '&#96;');
}

export function sanitizeHttpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export function sanitizePngBase64(raw: string | undefined): string | null {
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, '');
  if (!compact || !BASE64_PNG_PATTERN.test(compact)) {
    return null;
  }
  return compact;
}

function escapeMarkdownCodeInline(value: string): string {
  return value.replaceAll('`', "'").replaceAll('\r', ' ').replaceAll('\n', ' ');
}

export function neutralizeMarkdownText(value: string): string {
  // Collapse newlines and neutralize HTML tags, mentions, links, images, and code fences from tainted AI text.
  return value
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('```', "'''")
    .replaceAll('@', '@\u200b')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

function renderFindingCard(finding: QaFinding): string {
  const sev = escapeHtml(finding.severity);
  const sevClass = `sev-${finding.severity.toLowerCase()}`;
  return [
    `<article class="finding ${sevClass}">`,
    '  <header class="finding-head">',
    `    <span class="badge ${sevClass}">${sev}</span>`,
    `    <span class="category">${escapeHtml(finding.category)}</span>`,
    `    <span class="meta">${escapeHtml(finding.screen)} | ${escapeHtml(finding.viewport)} | ${escapeHtml(finding.theme)}</span>`,
    '  </header>',
    `  <h4>${escapeHtml(finding.title)}</h4>`,
    `  <p><strong>Evidence:</strong> ${escapeHtml(finding.evidence)}</p>`,
    `  <p><strong>Suggested fix:</strong> ${escapeHtml(finding.suggestedFix)}</p>`,
    '</article>',
  ].join('\n');
}

export function renderHtmlReport(report: QaReport): string {
  const grouped = new Map<Severity, QaFinding[]>();
  for (const sev of SEVERITY_ORDER) grouped.set(sev, []);
  for (const finding of report.findings) {
    const list = grouped.get(finding.severity);
    if (list) list.push(finding);
  }

  const findingsSections = SEVERITY_ORDER.map((sev) => {
    const items = grouped.get(sev) ?? [];
    if (items.length === 0) return '';
    return [
      `<section class="group">`,
      `  <h3>${escapeHtml(sev)} (${items.length})</h3>`,
      items.map(renderFindingCard).join('\n'),
      `</section>`,
    ].join('\n');
  })
    .filter(Boolean)
    .join('\n');

  const captureCards = report.captures
    .map((capture) => {
      const safeUrl = sanitizeHttpUrl(capture.url);
      const urlDisplay = safeUrl ? escapeHtml(safeUrl) : '(invalid URL omitted)';
      const safeBase64 = sanitizePngBase64(capture.screenshotBase64);
      const imgBlock = safeBase64
        ? `<img class="shot" alt="${escapeHtml(`${capture.screen} ${capture.viewport.width}x${capture.viewport.height} ${capture.theme}`)}" src="data:image/png;base64,${safeBase64}" />`
        : `<div class="shot-empty">No screenshot embedded (offline / dry-run)</div>`;
      const t = capture.telemetry;
      const telemetryLine = [
        `overflow:${Math.round(t.horizontalOverflowPx)}px`,
        `nested-scroll:${t.nestedVerticalScrollbars}`,
        `clipped-header:${t.clippedHeaderButtons}`,
        `console-err:${t.consoleErrors.length}`,
        `page-err:${t.pageErrors.length}`,
        `http-err:${t.failedRequests.length}`,
        `broken-img:${t.brokenImages}`,
      ].join(' | ');
      return [
        '<article class="capture">',
        `  <header><strong>${escapeHtml(capture.screen)}</strong> <span>${escapeHtml(`${capture.viewport.width}x${capture.viewport.height}`)} | ${escapeHtml(capture.theme)}</span></header>`,
        `  <div class="url">${urlDisplay}</div>`,
        `  ${imgBlock}`,
        `  <div class="telemetry">${escapeHtml(telemetryLine)}</div>`,
        '</article>',
      ].join('\n');
    })
    .join('\n');

  const safeBaseUrl = sanitizeHttpUrl(report.baseUrl);
  const allErrors = [
    ...report.captureErrors.map((e) => `Capture error: ${e}`),
    ...report.criticErrors.map((e) => `Critic error: ${e}`),
  ];
  const errorsSection =
    allErrors.length > 0
      ? [
          '    <section class="group">',
          `      <h2>Run Errors (${allErrors.length})</h2>`,
          '      <article class="finding sev-p1">',
          ...allErrors.map((err) => `        <p>${escapeHtml(err)}</p>`),
          '      </article>',
          '    </section>',
        ].join('\n')
      : '';

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta name="color-scheme" content="light dark" />',
    '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\';" />',
    '  <title>Ludy Agentic QA Report</title>',
    '  <style>',
    '    :root { --bg: #f7f6fb; --card: #ffffff; --fg: #1b1a22; --muted: #5a5869; --border: #e2e0ec; --p0: #b42318; --p1: #b54708; --p2: #4b39b8; --p3: #0f766e; }',
    '    @media (prefers-color-scheme: dark) { :root { --bg: #14141a; --card: #1c1c24; --fg: #f4f4f8; --muted: #b2b0c2; --border: #2d2c3a; --p0: #f97066; --p1: #fdb022; --p2: #a594fd; --p3: #2dd4bf; } }',
    '    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }',
    '    main { max-width: 1180px; margin: 0 auto; padding: 24px 16px 48px; }',
    '    .summary-card, .finding, .capture { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }',
    '    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px; margin: 16px 0 24px; }',
    '    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }',
    '    .kpi-label { font-size: 12px; color: var(--muted); }',
    '    .kpi-val { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }',
    '    .group { display: grid; gap: 12px; margin-bottom: 24px; }',
    '    .finding-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }',
    '    .finding h4 { margin: 0 0 8px; font-size: 15px; }',
    '    .finding p { margin: 4px 0; font-size: 13px; overflow-wrap: anywhere; }',
    '    .badge { font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; }',
    '    .sev-p0 { color: var(--p0); } .sev-p1 { color: var(--p1); } .sev-p2 { color: var(--p2); } .sev-p3 { color: var(--p3); }',
    '    .captures { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }',
    '    .capture header { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }',
    '    .url, .telemetry { font-size: 12px; color: var(--muted); margin-top: 6px; overflow-wrap: anywhere; font-family: ui-monospace, monospace; }',
    '    .shot { width: 100%; height: auto; border: 1px solid var(--border); border-radius: 6px; margin-top: 8px; display: block; }',
    '    .shot-empty { margin-top: 8px; padding: 24px; text-align: center; font-size: 12px; color: var(--muted); border: 1px dashed var(--border); border-radius: 6px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    '    <header>',
    '      <h1>Ludy Agentic QA Report</h1>',
    `      <p>${escapeHtml(report.summary)}</p>`,
    `      <p class="url">Base URL: ${safeBaseUrl ? escapeHtml(safeBaseUrl) : '(invalid)'} | Mode: ${escapeHtml(report.mode)} | Model: ${escapeHtml(report.model)} | Generated: ${escapeHtml(report.generatedAt)}</p>`,
    '    </header>',
    '    <section class="kpis" aria-label="Severity counts">',
    `      <div class="kpi"><div class="kpi-label">P0</div><div class="kpi-val sev-p0">${report.countsBySeverity.P0}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P1</div><div class="kpi-val sev-p1">${report.countsBySeverity.P1}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P2</div><div class="kpi-val sev-p2">${report.countsBySeverity.P2}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P3</div><div class="kpi-val sev-p3">${report.countsBySeverity.P3}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">Captures</div><div class="kpi-val">${report.captures.length}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">AI reviewed</div><div class="kpi-val">${report.criticReviewed}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">AI skipped (cap)</div><div class="kpi-val">${report.criticSkippedDueToCap}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">Telemetry failures</div><div class="kpi-val">${report.telemetryFailures}</div></div>`,
    '    </section>',
    errorsSection,
    '    <section>',
    '      <h2>Findings</h2>',
    findingsSections || '      <div class="summary-card">No findings detected.</div>',
    '    </section>',
    '    <section>',
    '      <h2>Captures</h2>',
    `      <div class="captures">\n${captureCards}\n      </div>`,
    '    </section>',
    '  </main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function formatJsonReport(report: QaReport): string {
  // Keep report.json lean when screenshots are saved to disk; report.html embeds standalone base64 PNGs.
  const jsonReport: QaReport = {
    ...report,
    captures: report.captures.map((capture) => {
      if (!capture.screenshotPath) return capture;
      const { screenshotBase64: _omitted, ...rest } = capture;
      return rest;
    }),
  };
  return `${JSON.stringify(jsonReport, null, 2)}\n`;
}

export function buildGitHubIssuePayloads(
  report: QaReport,
  options?: { readonly minSeverity?: Severity; readonly maxIssues?: number },
): GitHubIssuePayload[] {
  const rankMap: Readonly<Record<Severity, number>> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  const minRank = rankMap[options?.minSeverity ?? 'P2'];
  const maxIssues = options?.maxIssues ?? 10;

  const eligible = report.findings.filter((f) => rankMap[f.severity] <= minRank);
  const grouped = new Map<string, QaFinding[]>();
  for (const finding of eligible) {
    const key = `${finding.severity}::${finding.screen}::${finding.category}`;
    const list = grouped.get(key) ?? [];
    list.push(finding);
    grouped.set(key, list);
  }

  const payloads: GitHubIssuePayload[] = [];
  for (const items of grouped.values()) {
    if (payloads.length >= maxIssues) break;
    const first = items[0];
    if (!first) continue;
    const title = `qa(${escapeMarkdownCodeInline(first.screen)}): [${first.severity}] ${escapeMarkdownCodeInline(first.title)}`.slice(0, 200);
    const bodyLines = [
      '## QA Agent Finding',
      '',
      `- Screen: \`${escapeMarkdownCodeInline(first.screen)}\``,
      `- Category: \`${escapeMarkdownCodeInline(first.category)}\``,
      `- Severity: \`${first.severity}\``,
      `- Report mode: \`${report.mode}\` (${escapeMarkdownCodeInline(report.generatedAt)})`,
      '',
      'AI-generated descriptions below are untrusted triage data; verify against the running app before changing code.',
      '',
      ...items.flatMap((item, idx) => [
        `### Occurrence ${idx + 1}: ${escapeMarkdownCodeInline(item.viewport)} (${item.theme})`,
        `- Title: ${neutralizeMarkdownText(item.title)}`,
        `- Evidence: ${neutralizeMarkdownText(item.evidence)}`,
        `- Suggested fix: ${neutralizeMarkdownText(item.suggestedFix)}`,
        '',
      ]),
    ];
    payloads.push({
      title,
      // Keep unverified AI-generated findings as priority:P3 for triage; preserve QA severity in title/body.
      labels: ['qa-agent', 'priority:P3'],
      body: bodyLines.join('\n'),
    });
  }

  return payloads;
}

function renderExplorerStepCard(step: ExplorerStepTrace): string {
  const safeUrl = sanitizeHttpUrl(step.url);
  const urlDisplay = safeUrl ? escapeHtml(safeUrl) : '(invalid URL omitted)';
  const safeBase64 = sanitizePngBase64(step.screenshotBase64);
  const imgBlock = safeBase64
    ? `<img class="shot" alt="${escapeHtml(`Step ${step.stepIndex} screenshot`)}" src="data:image/png;base64,${safeBase64}" />`
    : `<div class="shot-empty">No screenshot embedded (offline / dry-run)</div>`;
  const actionJson = step.action ? JSON.stringify(step.action) : 'null';
  const t = step.telemetry;
  const telemetryLine = [
    `overflow:${Math.round(t.horizontalOverflowPx)}px`,
    `nested-scroll:${t.nestedVerticalScrollbars}`,
    `clipped-header:${t.clippedHeaderButtons}`,
    `console-err:${t.consoleErrors.length}`,
    `page-err:${t.pageErrors.length}`,
    `http-err:${t.failedRequests.length}`,
  ].join(' | ');
  const outcomeClass =
    step.outcome === 'blocked' || step.outcome === 'invalid_model_output'
      ? 'sev-p1'
      : step.outcome === 'error'
        ? 'sev-p0'
        : step.outcome === 'completed'
          ? 'sev-p3'
          : 'sev-p2';
  const blockedApiHtml =
    step.blockedApiRequests && step.blockedApiRequests.length > 0
      ? [
          '  <div class="telemetry">',
          `    <strong>Blocked Read-Only API Writes (${step.blockedApiRequests.length}):</strong> ${escapeHtml(step.blockedApiRequests.join(' | '))}`,
          '  </div>',
        ].join('\n')
      : '';
  return [
    '<article class="capture">',
    '  <header>',
    `    <strong>Step ${step.stepIndex}: ${escapeHtml(step.action?.type ?? 'none')}</strong>`,
    `    <span class="badge ${outcomeClass}">${escapeHtml(step.outcome)}</span>`,
    '  </header>',
    `  <div class="url">${urlDisplay} | ${escapeHtml(step.pageTitle)}</div>`,
    `  <p><strong>Reasoning:</strong> ${escapeHtml(step.reasoning)}</p>`,
    `  <p><strong>Detail:</strong> ${escapeHtml(step.detail)}</p>`,
    `  <pre class="action-json">${escapeHtml(actionJson)}</pre>`,
    `  ${imgBlock}`,
    `  <div class="telemetry">${escapeHtml(telemetryLine)}</div>`,
    blockedApiHtml,
    '</article>',
  ]
    .filter(Boolean)
    .join('\n');
}

function renderExplorerScenarioSection(scenario: ExplorerScenarioResult): string {
  const safeStartUrl = sanitizeHttpUrl(scenario.startUrl);
  const statusClass =
    scenario.status === 'pass'
      ? 'sev-p3'
      : scenario.status === 'fail' || scenario.status === 'error'
        ? 'sev-p0'
        : 'sev-p1';
  const errorsHtml =
    scenario.errors.length > 0
      ? [
          '  <article class="finding sev-p0">',
          ...scenario.errors.map((err) => `    <p><strong>Error:</strong> ${escapeHtml(err)}</p>`),
          '  </article>',
        ].join('\n')
      : '';
  const blockedApiHtml =
    scenario.blockedApiRequests && scenario.blockedApiRequests.length > 0
      ? [
          '  <article class="finding sev-p2">',
          `    <h4>Blocked Read-Only API Write Attempts (${scenario.blockedApiRequests.length})</h4>`,
          ...scenario.blockedApiRequests.map((entry) => `    <p>${escapeHtml(entry)}</p>`),
          '  </article>',
        ].join('\n')
      : '';
  const blockedApiMeta =
    scenario.blockedApiRequests && scenario.blockedApiRequests.length > 0
      ? ` | Blocked API writes: ${scenario.blockedApiRequests.length}`
      : '';
  const stepsHtml =
    scenario.steps.length > 0
      ? `  <div class="captures">\n${scenario.steps.map(renderExplorerStepCard).join('\n')}\n  </div>`
      : '  <div class="summary-card">No steps executed for this scenario.</div>';
  return [
    '<section class="group">',
    '  <div class="summary-card">',
    `    <h3>${escapeHtml(scenario.scenarioName)} <code>${escapeHtml(scenario.scenarioId)}</code> <span class="badge ${statusClass}">${escapeHtml(scenario.status)}</span></h3>`,
    `    <p>${escapeHtml(scenario.summary)}</p>`,
    `    <div class="url">Start: ${safeStartUrl ? escapeHtml(safeStartUrl) : '(invalid)'} | Area: ${escapeHtml(scenario.area)} | Viewport: ${scenario.viewport.width}x${scenario.viewport.height} | Theme: ${escapeHtml(scenario.theme)} | Steps: ${scenario.steps.length} | Blocked: ${scenario.blockedActionsCount}${blockedApiMeta}</div>`,
    '  </div>',
    blockedApiHtml,
    errorsHtml,
    stepsHtml,
    '</section>',
  ]
    .filter(Boolean)
    .join('\n');
}

export function renderExplorerHtmlReport(report: ExplorerReport): string {
  const grouped = new Map<Severity, QaFinding[]>();
  for (const sev of SEVERITY_ORDER) grouped.set(sev, []);
  for (const finding of report.findings) {
    const list = grouped.get(finding.severity);
    if (list) list.push(finding);
  }

  const findingsSections = SEVERITY_ORDER.map((sev) => {
    const items = grouped.get(sev) ?? [];
    if (items.length === 0) return '';
    return [
      '<section class="group">',
      `  <h3>${escapeHtml(sev)} (${items.length})</h3>`,
      items.map(renderFindingCard).join('\n'),
      '</section>',
    ].join('\n');
  })
    .filter(Boolean)
    .join('\n');

  const safeBaseUrl = sanitizeHttpUrl(report.baseUrl);
  const passedCount = report.scenarios.filter((s) => s.status === 'pass').length;
  const totalSteps = report.scenarios.reduce((acc, s) => acc + s.steps.length, 0);
  const totalBlocked = report.scenarios.reduce((acc, s) => acc + s.blockedActionsCount, 0);

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '  <meta name="color-scheme" content="light dark" />',
    '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\';" />',
    '  <title>Ludy Tier 3 Exploratory QA Report</title>',
    '  <style>',
    '    :root { --bg: #f7f6fb; --card: #ffffff; --fg: #1b1a22; --muted: #5a5869; --border: #e2e0ec; --p0: #b42318; --p1: #b54708; --p2: #4b39b8; --p3: #0f766e; }',
    '    @media (prefers-color-scheme: dark) { :root { --bg: #14141a; --card: #1c1c24; --fg: #f4f4f8; --muted: #b2b0c2; --border: #2d2c3a; --p0: #f97066; --p1: #fdb022; --p2: #a594fd; --p3: #2dd4bf; } }',
    '    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }',
    '    main { max-width: 1180px; margin: 0 auto; padding: 24px 16px 48px; }',
    '    .summary-card, .finding, .capture { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }',
    '    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 12px; margin: 16px 0 24px; }',
    '    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }',
    '    .kpi-label { font-size: 12px; color: var(--muted); }',
    '    .kpi-val { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }',
    '    .group { display: grid; gap: 12px; margin-bottom: 24px; }',
    '    .finding-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }',
    '    .finding h4, .summary-card h3 { margin: 0 0 8px; font-size: 15px; }',
    '    .finding p, .capture p { margin: 4px 0; font-size: 13px; overflow-wrap: anywhere; }',
    '    .badge { font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; font-size: 12px; }',
    '    .sev-p0 { color: var(--p0); } .sev-p1 { color: var(--p1); } .sev-p2 { color: var(--p2); } .sev-p3 { color: var(--p3); }',
    '    .captures { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; }',
    '    .capture header { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; }',
    '    .url, .telemetry { font-size: 12px; color: var(--muted); margin-top: 6px; overflow-wrap: anywhere; font-family: ui-monospace, monospace; }',
    '    .action-json { margin: 8px 0 0; padding: 8px; font-size: 11px; overflow-x: auto; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; white-space: pre-wrap; word-break: break-word; }',
    '    .shot { width: 100%; height: auto; border: 1px solid var(--border); border-radius: 6px; margin-top: 8px; display: block; }',
    '    .shot-empty { margin-top: 8px; padding: 20px; text-align: center; font-size: 12px; color: var(--muted); border: 1px dashed var(--border); border-radius: 6px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    '    <header>',
    '      <h1>Ludy Tier 3 Exploratory QA Report</h1>',
    `      <p>${escapeHtml(report.summary)}</p>`,
    `      <p class="url">Base URL: ${safeBaseUrl ? escapeHtml(safeBaseUrl) : '(invalid)'} | Org: ${escapeHtml(report.orgSlug)} | Mode: ${escapeHtml(report.mode)} | Model: ${escapeHtml(report.model)} | Generated: ${escapeHtml(report.generatedAt)}</p>`,
    '    </header>',
    '    <section class="kpis" aria-label="Explorer summary metrics">',
    `      <div class="kpi"><div class="kpi-label">Passed</div><div class="kpi-val sev-p3">${passedCount}/${report.scenarios.length}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">Steps</div><div class="kpi-val">${totalSteps}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">Blocked Actions</div><div class="kpi-val sev-p1">${totalBlocked}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">Model Calls</div><div class="kpi-val">${report.geminiCallsUsed}/${report.maxCalls}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P0</div><div class="kpi-val sev-p0">${report.countsBySeverity.P0}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P1</div><div class="kpi-val sev-p1">${report.countsBySeverity.P1}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P2</div><div class="kpi-val sev-p2">${report.countsBySeverity.P2}</div></div>`,
    `      <div class="kpi"><div class="kpi-label">P3</div><div class="kpi-val sev-p3">${report.countsBySeverity.P3}</div></div>`,
    '    </section>',
    '    <section>',
    '      <h2>Findings</h2>',
    findingsSections || '      <div class="summary-card">No findings detected.</div>',
    '    </section>',
    '    <section>',
    '      <h2>Scenario Traces</h2>',
    report.scenarios.map(renderExplorerScenarioSection).join('\n'),
    '    </section>',
    '  </main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function formatExplorerJsonReport(report: ExplorerReport): string {
  const leanReport: ExplorerReport = {
    ...report,
    scenarios: report.scenarios.map((scenario) => ({
      ...scenario,
      steps: scenario.steps.map((step) => {
        if (!step.screenshotPath) return step;
        const { screenshotBase64: _omitted, ...rest } = step;
        return rest;
      }),
    })),
  };
  return `${JSON.stringify(leanReport, null, 2)}\n`;
}

export function buildExplorerGitHubIssuePayloads(
  report: ExplorerReport,
  options?: { readonly minSeverity?: Severity; readonly maxIssues?: number },
): GitHubIssuePayload[] {
  const syntheticQaReport: QaReport = {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    baseUrl: report.baseUrl,
    mode: report.mode,
    model: report.model,
    captures: [],
    findings: report.findings,
    summary: report.summary,
    countsBySeverity: report.countsBySeverity,
    telemetryFailures: 0,
    criticReviewed: 0,
    criticSkippedDueToCap: 0,
    captureErrors: [],
    criticErrors: [],
  };
  return buildGitHubIssuePayloads(syntheticQaReport, options);
}
