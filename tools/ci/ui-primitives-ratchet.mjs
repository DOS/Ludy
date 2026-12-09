// SPDX-License-Identifier: AGPL-3.0-only
// Ratchet guard for app UI primitives (#7771, Wave 0C).
// Scans apps/app/src/{routes,components}/**/*.{ts,tsx} (excluding tests) and counts per-file
// occurrences of raw HTML controls, <12px micro-fonts, and native title= tooltips against
// tools/ci/ui-primitives-baseline.json. Fails if any file increases above baseline or any new
// file introduces a violation. Run with --update-baseline to shrink the baseline after cleanup.
//
// Usage: node tools/ci/ui-primitives-ratchet.mjs [--update-baseline]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
export const SCAN_DIRS = ['apps/app/src/routes', 'apps/app/src/components'];
export const BASELINE_PATH = join(ROOT, 'tools/ci/ui-primitives-baseline.json');

// PascalCase primitives that forward `title` directly to a native DOM tooltip attribute.
// Component props like <PageHeader title=...>, <Empty title=...>, <EntityHeaderBar title=...>,
// <ConfirmDialog title=...>, and <DisclosureCard title=...> are semantic headings, not native tooltips.
const NATIVE_TITLE_COMPONENTS = new Set([
  'Badge',
  'Button',
  'DropdownMenuItem',
  'Input',
  'Link',
  'SelectTrigger',
  'TabsTrigger',
  'Textarea',
]);

export const REGEX_RULES = [
  {
    id: 'raw-checkbox',
    re: /<input\b[^>]*\btype=["']checkbox["']/g,
    hint: 'Use @ludy/ui <Checkbox /> instead of raw <input type="checkbox">.',
  },
  {
    id: 'raw-select',
    re: /<select[\s>]/g,
    hint: 'Use @ludy/ui <Select /> instead of raw <select>.',
  },
  {
    id: 'raw-textarea',
    re: /<textarea[\s>]/g,
    hint: 'Use @ludy/ui <Textarea /> instead of raw <textarea>.',
  },
  {
    id: 'raw-table',
    re: /<table[\s>]/g,
    hint: 'Use @ludy/ui <Table /> or <DataTable /> instead of raw <table>.',
  },
  {
    id: 'raw-dialog',
    re: /<dialog[\s>]/g,
    hint: 'Use @ludy/ui <Dialog /> instead of raw <dialog>.',
  },
  {
    id: 'raw-details',
    re: /<details[\s>]/g,
    hint: 'Use @ludy/ui <DisclosureCard /> or <Collapsible /> instead of raw <details>.',
  },
  {
    id: 'micro-font',
    re: /\btext-\[(?:10|11)px\]/g,
    hint: 'Minimum UI font size is 12px (text-xs); replace text-[10px]/text-[11px].',
  },
];

export const NATIVE_TITLE_HINT =
  'Use @ludy/ui <Tooltip /> or <InfoPopover /> instead of native title= tooltips.';

export const RULE_HINTS = Object.fromEntries([
  ...REGEX_RULES.map((r) => [r.id, r.hint]),
  ['native-title', NATIVE_TITLE_HINT],
]);

// Blank block and line comments while preserving newlines so commented examples do not match.
export function stripComments(text) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, lead) => lead + blank(m.slice(lead.length)));
}

// Count native HTML `title=` attributes (on lowercase DOM tags or HTML-passthrough primitives)
// in linear time without backtracking.
export function countNativeTitle(code) {
  let count = 0;
  for (const m of code.matchAll(/\btitle=/g)) {
    const start = Math.max(0, m.index - 400);
    const before = code.slice(start, m.index);
    const tagMatch = before.match(/<([A-Za-z][A-Za-z0-9._]*)(?![\s\S]*<[A-Za-z/])/);
    if (!tagMatch) continue;
    const tagName = tagMatch[1];
    if (/^[a-z]/.test(tagName) || NATIVE_TITLE_COMPONENTS.has(tagName)) {
      count += 1;
    }
  }
  return count;
}

export function scanSource(text) {
  const code = stripComments(text);
  const counts = {};
  for (const rule of REGEX_RULES) {
    const matches = code.match(rule.re);
    if (matches && matches.length > 0) counts[rule.id] = matches.length;
  }
  const titleCount = countNativeTitle(code);
  if (titleCount > 0) counts['native-title'] = titleCount;
  return counts;
}

function isTestFile(relPath) {
  return /(?:^|\/)(?:__tests__|test)\//.test(relPath) || /\.(?:test|spec)\.(?:ts|tsx)$/.test(relPath);
}

function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'test' || entry.name === 'node_modules') continue;
      walkFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      const rel = relative(ROOT, full).split(sep).join('/');
      if (!isTestFile(rel)) out.push({ full, rel });
    }
  }
  return out;
}

export function collectCounts(root = ROOT) {
  const files = [];
  for (const dir of SCAN_DIRS) walkFiles(join(root, dir), files);
  files.sort((a, b) => a.rel.localeCompare(b.rel));

  const results = {};
  for (const { full, rel } of files) {
    const counts = scanSource(readFileSync(full, 'utf8'));
    const keys = Object.keys(counts).sort();
    if (keys.length > 0) {
      results[rel] = Object.fromEntries(keys.map((k) => [k, counts[k]]));
    }
  }
  return { fileCount: files.length, results };
}

export function compareAgainstBaseline(current, baseline) {
  const regressions = [];
  let improvements = 0;

  for (const [file, counts] of Object.entries(current)) {
    const baseFile = baseline[file] ?? {};
    for (const [rule, count] of Object.entries(counts)) {
      const allowed = baseFile[rule] ?? 0;
      if (count > allowed) {
        regressions.push({ file, rule, count, allowed, isNewFile: !(file in baseline) });
      } else if (count < allowed) {
        improvements += allowed - count;
      }
    }
  }

  for (const [file, baseFile] of Object.entries(baseline)) {
    const curFile = current[file] ?? {};
    for (const [rule, allowed] of Object.entries(baseFile)) {
      const count = curFile[rule] ?? 0;
      if (count < allowed && !(rule in curFile)) {
        improvements += allowed;
      }
    }
  }

  return { regressions, improvements };
}

function writeBaseline(results) {
  const totals = {};
  for (const counts of Object.values(results)) {
    for (const [rule, n] of Object.entries(counts)) {
      totals[rule] = (totals[rule] ?? 0) + n;
    }
  }
  const sortedTotals = Object.fromEntries(Object.keys(totals).sort().map((k) => [k, totals[k]]));
  const payload = {
    _comment:
      'Ratchet baseline for tools/ci/ui-primitives-ratchet.mjs (#7771). Shrink via --update-baseline as screens migrate to @ludy/ui primitives; never increase.',
    totals: sortedTotals,
    files: results,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return sortedTotals;
}

function main() {
  const update = process.argv.includes('--update-baseline');
  const { fileCount, results } = collectCounts();

  if (update) {
    const totals = writeBaseline(results);
    console.log(
      `ui-primitives-ratchet: updated baseline (${Object.keys(results).length} files with legacy counts across ${fileCount} scanned). Totals:`,
      totals,
    );
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  } catch (err) {
    console.error(`ui-primitives-ratchet: failed to read ${BASELINE_PATH}: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const baseline = parsed.files ?? {};
  const { regressions, improvements } = compareAgainstBaseline(results, baseline);

  if (regressions.length > 0) {
    console.error(`ui-primitives-ratchet FAILED: ${regressions.length} regression(s) found.\n`);
    for (const r of regressions) {
      const origin = r.isNewFile ? 'new file' : `baseline ${r.allowed}`;
      const hint = RULE_HINTS[r.rule] ?? '';
      console.error(`  ${r.file} [${r.rule}]: found ${r.count} (${origin}). ${hint}`);
    }
    console.error(
      '\nReplace raw HTML controls / micro-fonts / native title= with @ludy/ui primitives (DESIGN.md v4.6).',
    );
    process.exitCode = 1;
    return;
  }

  const note =
    improvements > 0
      ? ` (${improvements} fewer legacy occurrence(s) than baseline; run with --update-baseline to tighten)`
      : '';
  console.log(`ui-primitives-ratchet OK: ${fileCount} file(s) scanned, 0 regressions${note}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
