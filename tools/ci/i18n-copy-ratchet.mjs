// SPDX-License-Identifier: AGPL-3.0-only
// Ratchet guard for app i18n copy quality (#7771, Wave 0C; #8209).
// Imports apps/app/src/i18n/messages/vi.ts and en.ts directly via Node native TypeScript type
// stripping (so comments never produce false positives).
//
// Zero-allowlist hard failures:
//   - Both vi.ts and en.ts:
//     * Leaked GitHub issue numbers (#\d{3,5}\b)
//     * Forbidden dev jargon (decimal.js, SubjectVault, Stage N, Haversine, Crove, "tác tử AI", "khóa tác vụ")
//     * Literal Engage/reserved coworker names (\b(Dy|Uy|Hy)\b outside {placeholders})
//   - vi.ts only:
//     * Literal "Social" as an app/module name (\bSocial\b); use "Hộp thư & Bài đăng" (DESIGN.md, #3796)
//     * Unexplained email protocol jargon (\b(SMTP|DSN|SPF|DKIM|DMARC)\b), with an explicit allowlist
//       for DNS setup record labels that include plain-Vietnamese explanations
//
// Shrinking ratchet baselines (tools/ci/i18n-copy-baseline.json):
//   - longKeys (vi.ts): tracks legacy inline string keys exceeding 140 chars (excluding
//     progressive-disclosure suffixes *Info, *Help, *Legal, *Popover, *Details, *Body, *Disclaimer, *Checklist).
//   - legacyCoworkerKeys (vi.ts / en.ts): tracks legacy keys still naming literal Vy or Ly
//     (outside {placeholders} and LITERAL_COWORKER_ALLOWLIST). Any new literal Vy/Ly fails CI.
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

// Static permission labels that explicitly name the "Làm việc với Vy" capability.
export const LITERAL_COWORKER_ALLOWLIST = new Set([
  'commands.kernel.member.permission.set',
  'kernelErrors.codes.PERMISSION_MANAGE_FORBIDDEN',
  'kernelErrors.codes.VY_NOT_ALLOWED',
  'memberRoles.hints.crm.sales',
  'memberRoles.hints.desk.agent',
  'memberRoles.hints.finance.accountant',
  'memberRoles.hints.hr.manager',
  'memberRoles.hints.social.marketer',
  'memberRoles.hints.social.marketerAds',
]);

// DNS record setup labels that carry plain-Vietnamese parenthetical explanations.
export const EMAIL_JARGON_ALLOWLIST = new Set([
  'email.purpose.spf',
  'email.purpose.dkim',
  'email.purpose.dmarc',
]);

export const LEGACY_COWORKER_RE = /(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u;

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
  {
    id: 'literal-coworker-name',
    re: /(?<![\p{L}\p{N}_])(Dy|Uy|Hy)(?![\p{L}\p{N}_])/u,
    stripPlaceholders: true,
    hint: 'Use {sales}, {marketing}, or {system} placeholders instead of literal coworker names (DESIGN.md 1.1).',
  },
  {
    id: 'forbidden-app-name-social',
    re: /\bSocial\b/,
    locales: ['vi.ts'],
    stripPlaceholders: true,
    hint: 'Use "Hộp thư & Bài đăng" instead of "Social" in Vietnamese copy (DESIGN.md, #3796).',
  },
  {
    id: 'unexplained-email-jargon',
    re: /\b(SMTP|DSN|SPF|DKIM|DMARC)\b/i,
    locales: ['vi.ts'],
    stripPlaceholders: true,
    allowlist: EMAIL_JARGON_ALLOWLIST,
    hint: 'Rewrite email protocol jargon (SMTP, DSN, SPF, DKIM, DMARC) in plain Vietnamese.',
  },
];

// Strips simple ICU placeholder identifiers ({sales}, {gm}, {time}, ...) while keeping prose
// inside ICU plural/select branches visible to pattern rules.
export function stripPlaceholders(value) {
  return value.replace(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/g, '');
}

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
  const legacyCoworkerSet = new Set();

  const viEntries = flattenMessages(viCatalog);
  const enEntries = flattenMessages(enCatalog);

  for (const [locale, entries] of [
    ['vi.ts', viEntries],
    ['en.ts', enEntries],
  ]) {
    for (const [key, value] of entries) {
      const stripped = stripPlaceholders(value);
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.locales && !rule.locales.includes(locale)) continue;
        if (rule.allowlist && rule.allowlist.has(key)) continue;
        const target = rule.stripPlaceholders ? stripped : value;
        const match = rule.re.exec(target);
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
      if (!LITERAL_COWORKER_ALLOWLIST.has(key) && LEGACY_COWORKER_RE.test(stripped)) {
        legacyCoworkerSet.add(key);
      }
    }
  }

  for (const [key, value] of viEntries) {
    if (value.length > MAX_INLINE_CHARS && !isDisclosureKey(key)) {
      longKeys.push(key);
    }
  }

  longKeys.sort((a, b) => a.localeCompare(b));
  const legacyCoworkerKeys = [...legacyCoworkerSet].sort((a, b) => a.localeCompare(b));
  return {
    viCount: viEntries.length,
    enCount: enEntries.length,
    hardFailures,
    longKeys,
    legacyCoworkerKeys,
  };
}

export function evaluateBaseline(audit, baseline) {
  const allowedLong = new Set(baseline.longKeys ?? []);
  const currentLongSet = new Set(audit.longKeys);
  const newLongKeys = audit.longKeys.filter((k) => !allowedLong.has(k));
  const retiredLongCount = [...allowedLong].filter((k) => !currentLongSet.has(k)).length;

  const allowedCoworker = new Set(baseline.legacyCoworkerKeys ?? []);
  const currentCoworkerSet = new Set(audit.legacyCoworkerKeys);
  const newCoworkerKeys = audit.legacyCoworkerKeys.filter((k) => !allowedCoworker.has(k));
  const retiredCoworkerCount = [...allowedCoworker].filter((k) => !currentCoworkerSet.has(k)).length;

  return {
    newLongKeys,
    retiredLongCount,
    newCoworkerKeys,
    retiredCoworkerCount,
  };
}

function writeBaseline(longKeys, legacyCoworkerKeys) {
  const payload = {
    _comment:
      'Ratchet baseline for tools/ci/i18n-copy-ratchet.mjs (#7771, #8209). Lists legacy vi.ts inline keys exceeding 140 chars and legacy literal Vy/Ly keys outside placeholders. Shrink via --update-baseline as copy is tightened; never add new keys.',
    maxInlineChars: MAX_INLINE_CHARS,
    count: longKeys.length,
    longKeys,
    legacyCoworkerCount: legacyCoworkerKeys.length,
    legacyCoworkerKeys,
  };
  writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

async function main() {
  const update = process.argv.includes('--update-baseline');
  const [{ vi }, { en }] = await Promise.all([
    import(pathToFileURL(VI_PATH).href),
    import(pathToFileURL(EN_PATH).href),
  ]);

  const audit = auditCatalogs(vi, en);
  const { viCount, enCount, hardFailures, longKeys, legacyCoworkerKeys } = audit;

  if (hardFailures.length > 0) {
    console.error(`i18n-copy-ratchet FAILED: ${hardFailures.length} forbidden pattern(s) found.\n`);
    for (const f of hardFailures) {
      console.error(`  ${f.locale} [${f.rule}] ${f.key}: matched "${f.matched}". ${f.hint}`);
    }
    process.exitCode = 1;
    return;
  }

  if (update) {
    writeBaseline(longKeys, legacyCoworkerKeys);
    console.log(
      `i18n-copy-ratchet: updated baseline (${longKeys.length} legacy >${MAX_INLINE_CHARS}-char inline keys, ${legacyCoworkerKeys.length} legacy Vy/Ly keys across ${viCount} vi / ${enCount} en strings).`,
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

  const { newLongKeys, retiredLongCount, newCoworkerKeys, retiredCoworkerCount } = evaluateBaseline(
    audit,
    parsed,
  );

  if (newCoworkerKeys.length > 0) {
    console.error(
      `i18n-copy-ratchet FAILED: ${newCoworkerKeys.length} new key(s) use literal coworker name Vy or Ly.\n`,
    );
    for (const key of newCoworkerKeys) {
      console.error(`  [literal-coworker-name] ${key}`);
    }
    console.error(
      '\nUse {gm} or {finance} placeholders instead of literal Vy/Ly (DESIGN.md 1.1).',
    );
    process.exitCode = 1;
    return;
  }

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

  const retiredNotes = [];
  if (retiredLongCount > 0) retiredNotes.push(`${retiredLongCount} long-copy baseline key(s)`);
  if (retiredCoworkerCount > 0) retiredNotes.push(`${retiredCoworkerCount} legacy coworker baseline key(s)`);
  const note =
    retiredNotes.length > 0
      ? ` (${retiredNotes.join(', ')} cleaned up; run with --update-baseline to tighten)`
      : '';
  console.log(
    `i18n-copy-ratchet OK: ${viCount} vi / ${enCount} en strings checked, 0 forbidden patterns, 0 new literal coworker names, 0 new >${MAX_INLINE_CHARS}-char inline keys${note}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
