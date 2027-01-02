// SPDX-License-Identifier: AGPL-3.0-only
// Tier 3 exploratory QA scenario catalog for Ludy SME journeys and Midscene.js
// YAML/JSON scenario export helpers (issue #14474 Slice 2).
import type { Theme, ViewportSpec } from './rubric.ts';

export type ExplorerArea = 'shell' | 'finance' | 'crm';

export interface ExplorerCheckpoint {
  readonly id: string;
  readonly description: string;
  readonly targetRouteTemplate?: string;
  readonly assertRouteTemplates?: readonly string[];
  readonly emptyStateFallbackRouteTemplate?: string;
  readonly midsceneAction?: string;
  readonly midsceneAssert: string;
}

export interface ExplorerScenario {
  readonly id: string;
  readonly name: string;
  readonly area: ExplorerArea;
  readonly startRouteTemplate: string;
  readonly allowedPathPrefixes?: readonly string[];
  readonly viewport: ViewportSpec;
  readonly theme: Theme;
  readonly allowSidebarCollapse?: boolean;
  readonly goal: string;
  readonly checkpoints: readonly ExplorerCheckpoint[];
  readonly guardrails: readonly string[];
}

export interface MidsceneTaskStep {
  readonly aiAction?: string;
  readonly aiAssert?: string;
}

export interface MidsceneScenarioSpec {
  readonly web: {
    readonly url: string;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
  readonly tasks: readonly {
    readonly name: string;
    readonly flow: readonly MidsceneTaskStep[];
  }[];
}

const DEFAULT_DESKTOP_VIEWPORT: ViewportSpec = { name: 'desktop', width: 1440, height: 900 };
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export const EXPLORER_SCENARIOS: readonly ExplorerScenario[] = [
  {
    id: 'shell-calendar-nav',
    name: 'Workspace Shell & Calendar Navigation',
    area: 'shell',
    startRouteTemplate: '/{slug}/overview',
    allowedPathPrefixes: ['/{slug}/overview', '/{slug}/calendar'],
    viewport: DEFAULT_DESKTOP_VIEWPORT,
    theme: 'light',
    goal:
      'Verify the authenticated Ludy workspace shell (40px Global Top Bar, 64px primary app rail, sidebar navigation, single vertical scrollbar) and navigate to Calendar to inspect layout, controls, and Vietnamese typography.',
    checkpoints: [
      {
        id: 'overview-shell-chrome',
        description: 'Inspect Overview shell chrome, primary app rail, single vertical scrollbar, and concise headers.',
        targetRouteTemplate: '/{slug}/overview',
        midsceneAssert:
          'The workspace displays a single vertical scrollbar, a compact top bar with no clipped buttons, and readable navigation labels.',
      },
      {
        id: 'navigate-calendar',
        description: 'Navigate from the workspace shell to the Calendar screen.',
        targetRouteTemplate: '/{slug}/calendar',
        midsceneAction: 'Click the Calendar navigation item in the workspace sidebar or app rail.',
        midsceneAssert: 'The Calendar screen loads with visible calendar grid or agenda controls and zero error banners.',
      },
      {
        id: 'calendar-layout-check',
        description: 'Verify Calendar single scrollbar, whole-word Vietnamese headings, and aligned toolbar controls.',
        targetRouteTemplate: '/{slug}/calendar',
        midsceneAction: 'Scroll down slightly inside the calendar view to confirm smooth single-container scrolling.',
        midsceneAssert:
          'Calendar controls stay aligned inside the viewport with no double vertical scrollbars, no horizontal overflow, and intact Vietnamese diacritics.',
      },
    ],
    guardrails: [
      'Stay strictly inside the current organization route prefix.',
      'Do not delete calendar events, disconnect external calendars, or change workspace settings.',
    ],
  },
  {
    id: 'finance-invoices-approvals',
    name: 'Finance Invoice List & Approval Queue Inspection',
    area: 'finance',
    startRouteTemplate: '/{slug}/documents',
    allowedPathPrefixes: ['/{slug}/documents', '/{slug}/sales-invoices', '/{slug}/inbox'],
    viewport: DEFAULT_DESKTOP_VIEWPORT,
    theme: 'light',
    goal:
      'Inspect Finance purchase documents, sales invoices, and the approval queue in read-only mode. Check tabular right-aligned money columns, status badges, filter bar alignment, and absence of double scrollbars or errors.',
    checkpoints: [
      {
        id: 'documents-table-inspection',
        description: 'Inspect purchase documents and invoice list layout, filters, and money column alignment.',
        targetRouteTemplate: '/{slug}/documents',
        midsceneAssert:
          'The documents screen shows aligned headers and tabular money columns without horizontal overflow or clipped toolbar controls.',
      },
      {
        id: 'sales-invoices-inspection',
        description: 'Navigate to Sales Invoices and inspect list columns, status badges, and empty/populated states.',
        targetRouteTemplate: '/{slug}/sales-invoices',
        midsceneAction: 'Navigate to the Sales Invoices list view in Finance.',
        midsceneAssert:
          'Sales invoices render cleanly with aligned amount columns, legible status badges, and zero console or HTTP errors.',
      },
      {
        id: 'approval-queue-inspection',
        description: 'Navigate to the Approval Queue (Inbox) and inspect pending approval items without triggering payments.',
        targetRouteTemplate: '/{slug}/inbox',
        midsceneAction: 'Open the Approval Queue (Inbox) screen and inspect pending items in read-only mode.',
        midsceneAssert:
          'Approval queue items display clear actor, amount, and status context with a single vertical scrollbar and no clipped action buttons.',
      },
    ],
    guardrails: [
      'Read-only inspection only: never approve disbursements, issue e-invoices, trigger payments, or delete documents.',
      'Stay strictly inside the synthetic staging organization.',
    ],
  },
  {
    id: 'crm-pipeline-deal',
    name: 'CRM Pipeline & Deal Detail Inspection',
    area: 'crm',
    startRouteTemplate: '/{slug}/deals',
    allowedPathPrefixes: ['/{slug}/deals'],
    viewport: DEFAULT_DESKTOP_VIEWPORT,
    theme: 'light',
    goal:
      'Inspect the CRM deal pipeline board/list, open an existing deal detail page when present, and verify stage clarity, contact metadata, numeric totals, and single-scrollbar layout integrity.',
    checkpoints: [
      {
        id: 'pipeline-overview',
        description: 'Inspect the CRM Deals pipeline columns or list view, filter bar, and stage summary totals.',
        targetRouteTemplate: '/{slug}/deals',
        midsceneAssert:
          'CRM deals view renders aligned stage columns or table rows with whole-word labels and no clipped header actions.',
      },
      {
        id: 'open-deal-detail',
        description: 'Open the first visible synthetic deal (or verify clean empty state if no synthetic deals exist).',
        assertRouteTemplates: ['/{slug}/deals/{id}'],
        emptyStateFallbackRouteTemplate: '/{slug}/deals',
        midsceneAction: 'Click the first visible deal card or row in the CRM pipeline to open its detail view.',
        midsceneAssert:
          'Either a deal detail view opens with title, stage, value, and timeline, or a clear empty state is displayed with zero errors.',
      },
      {
        id: 'deal-detail-scroll-check',
        description: 'Scroll through the deal detail or pipeline screen to confirm clean layout and zero nested vertical scrollbars.',
        midsceneAction: 'Scroll down to inspect lower sections of the deal detail or pipeline view.',
        midsceneAssert:
          'Content scrolls smoothly without competing vertical scrollbars, overlapping text, or failed HTTP requests.',
      },
    ],
    guardrails: [
      'Do not delete deals, send customer emails/messages, or alter live billing/quote records.',
      'Stay strictly inside the current organization route prefix.',
    ],
  },
];

export function resolveScenarioRoute(routeTemplate: string, orgSlug: string, baseUrl?: string): string {
  if (!SLUG_PATTERN.test(orgSlug)) {
    throw new Error(`Invalid orgSlug "${orgSlug}"`);
  }
  const rawPath = routeTemplate.replaceAll('{slug}', encodeURIComponent(orgSlug));
  const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (!baseUrl) {
    return normalizedPath;
  }
  const basePathPrefix = new URL(baseUrl).pathname.replace(/\/+$/, '');
  return `${basePathPrefix}${normalizedPath}`;
}

export function buildScenarioStartUrl(baseUrl: string, scenario: ExplorerScenario, orgSlug: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported baseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('baseUrl must not include embedded credentials');
  }
  const normalizedBase = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  return `${normalizedBase}${resolveScenarioRoute(scenario.startRouteTemplate, orgSlug)}`;
}

export function resolveExplorerScenarios(selected: readonly string[]): ExplorerScenario[] {
  const normalized = selected.map((item) => item.trim()).filter(Boolean);
  if (normalized.length === 0 || normalized.includes('all')) {
    return [...EXPLORER_SCENARIOS];
  }
  const byId = new Map(EXPLORER_SCENARIOS.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const out: ExplorerScenario[] = [];
  for (const id of normalized) {
    if (seen.has(id)) continue;
    const match = byId.get(id);
    if (!match) {
      const validIds = EXPLORER_SCENARIOS.map((s) => s.id).join(', ');
      throw new Error(`Unknown explorer scenario "${id}". Valid scenarios: all, ${validIds}`);
    }
    seen.add(id);
    out.push(match);
  }
  return out;
}

export function exportScenarioAsMidsceneJson(
  scenario: ExplorerScenario,
  options: { readonly baseUrl: string; readonly orgSlug: string },
): MidsceneScenarioSpec {
  const url = buildScenarioStartUrl(options.baseUrl, scenario, options.orgSlug);
  const flow: MidsceneTaskStep[] = [];
  for (const checkpoint of scenario.checkpoints) {
    if (checkpoint.midsceneAction) {
      flow.push({ aiAction: checkpoint.midsceneAction });
    }
    flow.push({ aiAssert: checkpoint.midsceneAssert });
  }
  return {
    web: {
      url,
      viewportWidth: scenario.viewport.width,
      viewportHeight: scenario.viewport.height,
    },
    tasks: [
      {
        name: scenario.name,
        flow,
      },
    ],
  };
}

function yamlComment(text: string): string {
  return text.replace(/[\r\n\u0085\u2028\u2029]+/g, ' ').trim();
}

function yamlQuotedString(value: string): string {
  // JSON double-quoted strings are valid YAML 1.2 scalars; escape Unicode line separators for YAML 1.1 compatibility too.
  return JSON.stringify(value)
    .replaceAll('\u0085', '\\u0085')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

export function exportScenarioAsMidsceneYaml(
  scenario: ExplorerScenario,
  options: { readonly baseUrl: string; readonly orgSlug: string },
): string {
  const spec = exportScenarioAsMidsceneJson(scenario, options);
  const lines: string[] = [
    '# Midscene.js exploratory QA scenario exported by Ludy QA Agent (issue #14474)',
    `# Scenario ID: ${yamlComment(scenario.id)}`,
    `# Goal: ${yamlComment(scenario.goal)}`,
    'web:',
    `  url: ${yamlQuotedString(spec.web.url)}`,
    `  viewportWidth: ${spec.web.viewportWidth}`,
    `  viewportHeight: ${spec.web.viewportHeight}`,
    'tasks:',
  ];

  for (const task of spec.tasks) {
    lines.push(`  - name: ${yamlQuotedString(task.name)}`);
    lines.push('    flow:');
    for (const step of task.flow) {
      if (step.aiAction !== undefined) {
        lines.push(`      - aiAction: ${yamlQuotedString(step.aiAction)}`);
      }
      if (step.aiAssert !== undefined) {
        lines.push(`      - aiAssert: ${yamlQuotedString(step.aiAssert)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
