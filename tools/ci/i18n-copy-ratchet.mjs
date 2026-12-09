// SPDX-License-Identifier: AGPL-3.0-only
// Ratchet guard for app i18n copy quality (#7771, Wave 0C).
// Imports apps/app/src/i18n/messages/vi.ts and en.ts directly via Node native TypeScript type
// stripping (so comments never produce false positives).
//
// Zero-allowlist hard failures (both vi.ts and en.ts):
//   - Leaked GitHub issue numbers (#\d{3,5}\b)
//   - Forbidden dev jargon (decimal.js, SubjectVault, Stage N, Haversine, Crove, "tác tử AI", "khóa tác vụ")
//
// Shrinking ratchet allowlist (tools/ci/i18n-copy-baseline.json, vi.ts):
//   - Tracks inline string keys exceeding 140 chars (excluding progressive-disclosure suffixes
//     *Info, *Help, *Legal, *Popover, *Details, *Body, *Disclaimer, *Checklist).
//   - Fails if any new >140-char inline key is added.
//
// Usage: node tools/ci/i18n-copy-ratchet.mjs [--update-baseline]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
export const VI_PATH = join(ROOT, 'apps/app/src/i18n/messages/vi.ts');
export const EN_PATH = join(ROOT, 'apps/app/src/i18n/messages/en.ts');
export const BASELINE_PATH = join(ROOT, 'tools/ci/i18n-copy-baseline.json');

export const MAX_INLINE_CHARS = 140;

export const DISCLOSURE_KEY_SUFFIX =
  /(?:Info|Help|Legal|Popover|Details|Body|Disclaimer|Checklist)$/;

export const FORBIDDEN_PATTERNS = [
  {
    id: 'leaked-issue-id',
    re: /#\d{3,5}\b/,
    hint: 'Remove internal GitHub issue numbers from user-facing copy.',
  },
  {
    id: 'dev-jargon-decimal-js',
    re: /\bdecimal\.js\b/i,
    hint: 'Never expose internal library names (decimal.js) in user-facing copy.',
  },
  {
    id: 'dev-jargon-subject-vault',
    re: /\bSubjectVault\b/,
    hint: 'Never expose internal class/table names (SubjectVault) in user-facing copy.',
  },
  {
    id: 'dev-jargon-stage',
    re: /\bStage\s+\d+[A-Z]?\b/,
    hint: 'Never expose internal rollout stage labels (Stage 8A, etc.) in user-facing copy.',
  },
  {
    id: 'dev-jargon-haversine',
    re: /\bHaversine\b/i,
    hint: 'Use plain distance language instead of algorithm names (Haversine).',
  },
  {
    id: 'legacy-brand-crove',
    re: /\bCrove\b/,
    hint: 'Use Ludy (or {brand}), never the retired brand name Crove.',
  },
  {
    id: 'forbidden-ai-term',
    re: /tác tử AI/i,
    hint: 'Use "đồng nghiệp AI" (or "trợ lý" for Vy only), never "tác tử AI" (DESIGN.md 1.1).',
  },
  {
    id: 'dev-jargon-task-lock',
    re: /khóa tác vụ/i,
    hint: 'Replace dev jargon "khóa tác vụ" with plain Vietnamese.',
  },
];

export function flattenMessages(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.push([key, v]);
    } else if (v && typeof v === 'object') {
      flattenMessages(v, key, out);
    }
  }
  return out;
}

export function isDisclosureKey(dotKey) {
  const leaf = dotKey.slice(dotKey.lastIndexOf('.') + 1);
  return DISCLOSURE_KEY_SUFFIX.test(leaf);
}

export function auditCatalogs(viCatalog, enCatalog) {
  const hardFailures = [];
  const longKeys = [];

  const viEntries = flattenMessages(viCatalog);
  const enEntries = flattenMessages(enCatalog);

  for (const [locale, entries] of [
    ['vi.ts', viEntries],
    ['en.ts', enEntries],
  ]) {
    for (const [key, value] of entries) {
      for (const rule of FORBIDDEN_PATTERNS) {
        const match = rule.re.exec(value);
        if (match) {
          hardFailures.push({
            locale,
            key,
            rule: rule.id,
            matched: match[0],
            hint: rule.hint,
          });
        }
      }
    }
  }

  for (const [key, value] of viEntries) {
    if (value.length > MAX_INLINE_CHARS && !isDisclosureKey(key)) {
      longKeys.push(key);
    }
  }

  longKeys.sort((a, b) => a.localeCompare(b));
  return {
    viCount: viEntries.length,
    enCount: enEntries.length,
    hardFailures,
    longKeys,
  };
}

function writeBaseline(longKeys) {
  const payload = {
    _comment:
      'Ratchet baseline for tools/ci/i18n-copy-ratchet.mjs (#7771). Lists legacy vi.ts inline keys exceeding 140 chars (excluding InfoPopover/disclosure suffixes). Shrink via --update-baseline as copy is tightened; never add new keys.',
    maxInlineChars: MAX_INLINE_CHARS,
    count: longKeys.length,
    longKeys,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function main() {
  const update = process.argv.includes('--update-baseline');
  const [{ vi }, { en }] = await Promise.all([
    import(pathToFileURL(VI_PATH).href),
    import(pathToFileURL(EN_PATH).href),
  ]);

  const { viCount, enCount, hardFailures, longKeys } = auditCatalogs(vi, en);

  if (hardFailures.length > 0) {
    console.error(`i18n-copy-ratchet FAILED: ${hardFailures.length} forbidden pattern(s) found.\n`);
    for (const f of hardFailures) {
      console.error(`  ${f.locale} [${f.rule}] ${f.key}: matched "${f.matched}". ${f.hint}`);
    }
    process.exitCode = 1;
    return;
  }

  if (update) {
    writeBaseline(longKeys);
    console.log(
      `i18n-copy-ratchet: updated baseline (${longKeys.length} legacy >${MAX_INLINE_CHARS}-char inline keys across ${viCount} vi / ${enCount} en strings).`,
    );
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  } catch (err) {
    console.error(`i18n-copy-ratchet: failed to read ${BASELINE_PATH}: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const allowed = new Set(parsed.longKeys ?? []);
  const currentLongSet = new Set(longKeys);
  const newLongKeys = longKeys.filter((k) => !allowed.has(k));
  const retiredCount = [...allowed].filter((k) => !currentLongSet.has(k)).length;

  if (newLongKeys.length > 0) {
    console.error(
      `i18n-copy-ratchet FAILED: ${newLongKeys.length} new inline vi.ts key(s) exceed ${MAX_INLINE_CHARS} chars.\n`,
    );
    for (const key of newLongKeys) {
      console.error(`  vi.ts [inline-copy-budget] ${key}`);
    }
    console.error(
      '\nKeep inline subtitles <= 75 chars and inline copy <= 140 chars; move deep rules into an InfoPopover (*Info/*Help/*Legal/*Popover/*Details/*Body/*Disclaimer/*Checklist).',
    );
    process.exitCode = 1;
    return;
  }

  const note =
    retiredCount > 0
      ? ` (${retiredCount} baseline key(s) cleaned up; run with --update-baseline to tighten)`
      : '';
  console.log(
    `i18n-copy-ratchet OK: ${viCount} vi / ${enCount} en strings checked, 0 forbidden patterns, 0 new >${MAX_INLINE_CHARS}-char inline keys${note}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
