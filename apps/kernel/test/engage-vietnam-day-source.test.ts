// SPDX-License-Identifier: AGPL-3.0-only
// Static source guard against UTC "today" (`toISOString().slice(0, 10)`) in Engage modules
// and stale "0 giờ UTC" daily-draft reset messages (#8208).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const ENGAGE_SRC_DIRS = [
  'modules/ads/src',
  'modules/email/src',
  'modules/social/src',
  'modules/crm/src',
];
const MCP_DRAFT_LIMIT_FILES = [
  'apps/kernel/src/mcp-engage-write.ts',
  'apps/kernel/src/mcp-endpoint.ts',
  'apps/kernel/src/mcp-engage-month-summary.ts',
];

// Matches wall-clock UTC "today" / "this month" patterns; ignores pure date-column serializers (`value.toISOString().slice(0, 10)`).
const FORBIDDEN_UTC_TODAY = /\b(?:new\s+Date\(\s*\)\.toISOString\(\)\.slice\(\s*0\s*,\s*(?:7|10)\s*\)|(?:ctx\.now|now)\.toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\))/;

function listTsFiles(relDir: string): string[] {
  const absDir = join(root, relDir);
  const out: string[] = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...listTsFiles(rel));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(rel);
    }
  }
  return out;
}

describe('Engage modules use Vietnam calendar day helpers instead of UTC toISOString().slice(0, 10) (#8208)', () => {
  it('scans every Engage module source file', () => {
    const files = ENGAGE_SRC_DIRS.flatMap(listTsFiles);
    expect(files).toEqual(
      expect.arrayContaining([
        'modules/ads/src/attribution.ts',
        'modules/ads/src/mcp.ts',
        'modules/ads/src/managed-spend.ts',
        'modules/email/src/campaigns.ts',
      ]),
    );
  });

  it('forbids UTC wall-clock toISOString().slice(0, 10) for today in Engage modules', () => {
    const violations: string[] = [];
    for (const file of ENGAGE_SRC_DIRS.flatMap(listTsFiles)) {
      const lines = readFileSync(join(root, file), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (/^\s*\/\//.test(line)) continue;
        if (FORBIDDEN_UTC_TODAY.test(line)) {
          violations.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('forbids stale "0 giờ UTC" daily-draft reset messages in MCP handlers', () => {
    const violations: string[] = [];
    for (const file of MCP_DRAFT_LIMIT_FILES) {
      const lines = readFileSync(join(root, file), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (/^\s*\/\//.test(line)) continue;
        if (line.includes('0 giờ UTC')) {
          violations.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
