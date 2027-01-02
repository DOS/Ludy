// SPDX-License-Identifier: AGPL-3.0-only
// Strict Zod schemas, tainted AI JSON validation, finding deduplication/sorting,
// and deterministic DOM telemetry finding extraction (issue #14474).
// Uses the workspace's existing zod dependency from packages/kernel-contract with zero new npm installs.
import { createRequire } from 'node:module';
import { RUBRIC_CATEGORIES, type RubricCategory, type Theme, type ViewportSpec } from './rubric.ts';

export type Severity = 'P0' | 'P1' | 'P2' | 'P3';
export type RunMode = 'dry-run' | 'vertex' | 'studio';

export interface DomTelemetry {
  readonly horizontalOverflowPx: number;
  readonly nestedVerticalScrollbars: number;
  readonly clippedHeaderButtons: number;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly string[];
  readonly brokenImages: number;
  readonly bodyTextLength: number;
  readonly hasUnexpectedSidebarCollapse: boolean;
}

export interface ScreenCapture {
  readonly screen: string;
  readonly url: string;
  readonly viewport: ViewportSpec;
  readonly theme: Theme;
  readonly screenshotPath?: string;
  readonly screenshotBase64?: string;
  readonly telemetry: DomTelemetry;
  readonly capturedAt: string;
}

export interface QaFinding {
  readonly severity: Severity;
  readonly screen: string;
  readonly viewport: string;
  readonly theme: Theme;
  readonly category: RubricCategory;
  readonly title: string;
  readonly evidence: string;
  readonly suggestedFix: string;
}

export interface CriticResponse {
  readonly summary: string;
  readonly findings: readonly QaFinding[];
}

export interface SeverityCounts {
  readonly P0: number;
  readonly P1: number;
  readonly P2: number;
  readonly P3: number;
}

export interface QaReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly baseUrl: string;
  readonly mode: RunMode;
  readonly model: string;
  readonly captures: readonly ScreenCapture[];
  readonly findings: readonly QaFinding[];
  readonly summary: string;
  readonly countsBySeverity: SeverityCounts;
  readonly telemetryFailures: number;
  readonly criticReviewed: number;
  readonly criticSkippedDueToCap: number;
  readonly captureErrors: readonly string[];
  readonly criticErrors: readonly string[];
}

export const MAX_MODEL_RESPONSE_BYTES = 256 * 1024;
export const MAX_FINDINGS_PER_CAPTURE = 50;

const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export interface ZodSafeParseSuccess<T> {
  readonly success: true;
  readonly data: T;
}

export interface ZodSafeParseFailure {
  readonly success: false;
  readonly error: {
    readonly issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[];
  };
}

export interface ZodSchemaLike<T> {
  safeParse(input: unknown): ZodSafeParseSuccess<T> | ZodSafeParseFailure;
  min(n: number): ZodSchemaLike<T>;
  max(n: number): ZodSchemaLike<T>;
  trim(): ZodSchemaLike<T>;
  int(): ZodSchemaLike<T>;
  finite(): ZodSchemaLike<T>;
  optional(): ZodSchemaLike<T | undefined>;
  nullable(): ZodSchemaLike<T | null>;
}

export interface ZodNamespaceLike {
  strictObject<Shape extends Record<string, ZodSchemaLike<unknown>>>(shape: Shape): ZodSchemaLike<Record<string, unknown>>;
  discriminatedUnion<Discriminator extends string>(
    discriminator: Discriminator,
    options: readonly ZodSchemaLike<Record<string, unknown>>[],
  ): ZodSchemaLike<Record<string, unknown>>;
  string(): ZodSchemaLike<string>;
  number(): ZodSchemaLike<number>;
  boolean(): ZodSchemaLike<boolean>;
  array<T>(item: ZodSchemaLike<T>): ZodSchemaLike<T[]>;
  enum<const Values extends readonly [string, ...string[]]>(values: Values): ZodSchemaLike<Values[number]>;
  literal<const V extends string | number | boolean>(value: V): ZodSchemaLike<V>;
  iso: {
    datetime(): ZodSchemaLike<string>;
  };
}

interface ZodModuleLike {
  readonly z: ZodNamespaceLike;
}

const requireFromContract = createRequire(new URL('../../packages/kernel-contract/package.json', import.meta.url));
const zodModule = requireFromContract('zod') as ZodModuleLike;
export const z = zodModule.z;

export const boundedString = (minLen: number, maxLen: number): ZodSchemaLike<string> =>
  z.string().trim().min(minLen).max(maxLen);

export const boundedStringList = (maxItems: number, maxLen: number): ZodSchemaLike<string[]> =>
  z.array(boundedString(1, maxLen)).max(maxItems);

export const SeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export const ThemeSchema = z.enum(['light', 'dark']);
export const RubricCategorySchema = z.enum(RUBRIC_CATEGORIES as unknown as readonly [RubricCategory, ...RubricCategory[]]);

export const ViewportSpecSchema = z.strictObject({
  name: boundedString(1, 40),
  width: z.number().int().finite().min(200).max(5120),
  height: z.number().int().finite().min(200).max(5120),
});

export const DomTelemetrySchema = z.strictObject({
  horizontalOverflowPx: z.number().finite().min(0).max(100_000),
  nestedVerticalScrollbars: z.number().int().finite().min(0).max(1000),
  clippedHeaderButtons: z.number().int().finite().min(0).max(1000),
  consoleErrors: boundedStringList(100, 1000),
  pageErrors: boundedStringList(100, 1000),
  failedRequests: boundedStringList(100, 1000),
  brokenImages: z.number().int().finite().min(0).max(1000),
  bodyTextLength: z.number().int().finite().min(0).max(10_000_000),
  hasUnexpectedSidebarCollapse: z.boolean(),
});

export const QaFindingSchema = z.strictObject({
  severity: SeveritySchema,
  screen: boundedString(1, 120),
  viewport: boundedString(1, 40),
  theme: ThemeSchema,
  category: RubricCategorySchema,
  title: boundedString(1, 200),
  evidence: boundedString(1, 2000),
  suggestedFix: boundedString(1, 2000),
});

export const CriticResponseSchema = z.strictObject({
  summary: boundedString(1, 2000),
  findings: z.array(QaFindingSchema).max(MAX_FINDINGS_PER_CAPTURE),
});

export const ScreenCaptureSchema = z.strictObject({
  screen: boundedString(1, 120),
  url: boundedString(1, 2000),
  viewport: ViewportSpecSchema,
  theme: ThemeSchema,
  screenshotPath: boundedString(1, 1000).optional(),
  screenshotBase64: z.string().max(15_000_000).optional(),
  telemetry: DomTelemetrySchema,
  capturedAt: z.iso.datetime(),
});

export const SeverityCountsSchema = z.strictObject({
  P0: z.number().int().finite().min(0),
  P1: z.number().int().finite().min(0),
  P2: z.number().int().finite().min(0),
  P3: z.number().int().finite().min(0),
});

export const QaReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  generatedAt: z.iso.datetime(),
  baseUrl: boundedString(1, 2000),
  mode: z.enum(['dry-run', 'vertex', 'studio']),
  model: boundedString(1, 200),
  captures: z.array(ScreenCaptureSchema).max(200),
  findings: z.array(QaFindingSchema).max(1000),
  summary: boundedString(1, 4000),
  countsBySeverity: SeverityCountsSchema,
  telemetryFailures: z.number().int().finite().min(0),
  criticReviewed: z.number().int().finite().min(0),
  criticSkippedDueToCap: z.number().int().finite().min(0),
  captureErrors: boundedStringList(200, 1000),
  criticErrors: boundedStringList(200, 1000),
});

export function formatZodIssues(
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[],
): string {
  if (issues.length === 0) return 'Schema validation failed';
  return issues
    .slice(0, 8)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

export function validateDomTelemetry(raw: unknown): ValidationResult<DomTelemetry> {
  const result = DomTelemetrySchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: formatZodIssues(result.error.issues) };
  }
  return { ok: true, data: result.data as unknown as DomTelemetry };
}

export function validateCriticResponse(raw: unknown): ValidationResult<CriticResponse> {
  const result = CriticResponseSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: formatZodIssues(result.error.issues) };
  }
  return { ok: true, data: result.data as unknown as CriticResponse };
}

export function validateQaReport(raw: unknown): ValidationResult<QaReport> {
  const result = QaReportSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: formatZodIssues(result.error.issues) };
  }
  return { ok: true, data: result.data as unknown as QaReport };
}

export function parseJsonFromModelText(text: string): ValidationResult<unknown> {
  if (Buffer.byteLength(text, 'utf8') > MAX_MODEL_RESPONSE_BYTES) {
    return { ok: false, error: `Model response exceeds ${MAX_MODEL_RESPONSE_BYTES} bytes` };
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return { ok: false, error: 'Model response text is empty' };
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced && fenced[1] !== undefined ? fenced[1].trim() : trimmed;
  try {
    return { ok: true, data: JSON.parse(candidate) as unknown };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON';
    return { ok: false, error: `Failed to parse model JSON: ${message}` };
  }
}

export function countBySeverity(findings: readonly QaFinding[]): SeverityCounts {
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  let p3 = 0;
  for (const finding of findings) {
    if (finding.severity === 'P0') p0 += 1;
    else if (finding.severity === 'P1') p1 += 1;
    else if (finding.severity === 'P2') p2 += 1;
    else p3 += 1;
  }
  return { P0: p0, P1: p1, P2: p2, P3: p3 };
}

function normalizeDedupKey(finding: QaFinding): string {
  const titleKey = finding.title.trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    finding.screen.trim().toLowerCase(),
    finding.viewport.trim().toLowerCase(),
    finding.theme,
    finding.category,
    titleKey,
  ].join('||');
}

export function deduplicateAndSortFindings(findings: readonly QaFinding[]): QaFinding[] {
  const byKey = new Map<string, QaFinding>();
  for (const finding of findings) {
    const key = normalizeDedupKey(finding);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, finding);
      continue;
    }
    const existingRank = SEVERITY_RANK[existing.severity];
    const nextRank = SEVERITY_RANK[finding.severity];
    if (nextRank < existingRank || (nextRank === existingRank && finding.evidence.length > existing.evidence.length)) {
      byKey.set(key, finding);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (rankDiff !== 0) return rankDiff;
    const screenDiff = a.screen.localeCompare(b.screen);
    if (screenDiff !== 0) return screenDiff;
    const viewportDiff = a.viewport.localeCompare(b.viewport);
    if (viewportDiff !== 0) return viewportDiff;
    const themeDiff = a.theme.localeCompare(b.theme);
    if (themeDiff !== 0) return themeDiff;
    const categoryDiff = a.category.localeCompare(b.category);
    if (categoryDiff !== 0) return categoryDiff;
    return a.title.localeCompare(b.title);
  });
}

export function deriveTelemetryFindings(capture: ScreenCapture): QaFinding[] {
  const viewport = `${capture.viewport.width}x${capture.viewport.height}`;
  const t = capture.telemetry;
  const out: QaFinding[] = [];

  if (t.pageErrors.length > 0) {
    out.push({
      severity: 'P0',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'console_network_error',
      title: `Uncaught page errors detected (${t.pageErrors.length})`,
      evidence: t.pageErrors.slice(0, 5).join(' | ').slice(0, 2000),
      suggestedFix: 'Investigate and fix the uncaught runtime exception before release.',
    });
  }

  if (t.horizontalOverflowPx > 1) {
    out.push({
      severity: 'P1',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'overflow_clipping',
      title: `Horizontal overflow of ${Math.round(t.horizontalOverflowPx)}px`,
      evidence: `documentElement.scrollWidth exceeded clientWidth by ${Math.round(t.horizontalOverflowPx)}px at ${viewport}.`,
      suggestedFix: 'Add responsive wrapping, min-w-0 on flex/grid children, or overflow-x-auto on wide data tables.',
    });
  }

  if (t.nestedVerticalScrollbars > 0) {
    out.push({
      severity: 'P1',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'double_scrollbar',
      title: `Nested vertical scrollbars detected (${t.nestedVerticalScrollbars})`,
      evidence: `Found ${t.nestedVerticalScrollbars} vertically scrollable container(s) competing with an ancestor scroll container.`,
      suggestedFix: 'Remove redundant fixed height/overflow-y-auto wrappers so the page uses one primary vertical scroll area.',
    });
  }

  if (t.clippedHeaderButtons > 0) {
    out.push({
      severity: 'P1',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'overflow_clipping',
      title: `Clipped header controls detected (${t.clippedHeaderButtons})`,
      evidence: `${t.clippedHeaderButtons} button(s) or link(s) extended past the header container bounds at ${viewport}.`,
      suggestedFix: 'Compact header labels, collapse secondary actions into a menu, or adjust responsive breakpoints.',
    });
  }

  if (t.consoleErrors.length > 0) {
    out.push({
      severity: 'P1',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'console_network_error',
      title: `Console errors detected (${t.consoleErrors.length})`,
      evidence: t.consoleErrors.slice(0, 5).join(' | ').slice(0, 2000),
      suggestedFix: 'Resolve the failing console errors or handle the rejected state explicitly in the UI.',
    });
  }

  if (t.failedRequests.length > 0) {
    out.push({
      severity: 'P1',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'console_network_error',
      title: `Failed HTTP requests detected (${t.failedRequests.length})`,
      evidence: t.failedRequests.slice(0, 5).join(' | ').slice(0, 2000),
      suggestedFix: 'Check backend route availability, auth cookies, or client request handling for the failing URLs.',
    });
  }

  if (t.brokenImages > 0) {
    out.push({
      severity: 'P2',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'cross_app_consistency',
      title: `Broken images detected (${t.brokenImages})`,
      evidence: `${t.brokenImages} img element(s) finished loading with naturalWidth === 0.`,
      suggestedFix: 'Verify asset paths, CDN availability, and fallback placeholders.',
    });
  }

  if (t.bodyTextLength < 20) {
    out.push({
      severity: 'P0',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'console_network_error',
      title: `Blank or near-empty page rendered (${t.bodyTextLength} chars)`,
      evidence: `Rendered document body text length was ${t.bodyTextLength} characters at ${viewport}.`,
      suggestedFix: 'Verify route loading, auth state, and error boundaries for this screen.',
    });
  }

  if (t.hasUnexpectedSidebarCollapse) {
    out.push({
      severity: 'P2',
      screen: capture.screen,
      viewport,
      theme: capture.theme,
      category: 'sidebar_collapse',
      title: 'Unexpected desktop sidebar collapse control',
      evidence: 'Detected a visible sidebar collapse button on a standard non-chat desktop screen.',
      suggestedFix: 'Hide redundant desktop sidebar collapse controls outside Chat/Vy and rail-only views per DESIGN.md.',
    });
  }

  return out;
}
