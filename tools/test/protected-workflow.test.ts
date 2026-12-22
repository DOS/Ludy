// SPDX-License-Identifier: AGPL-3.0-only
// Regression checks for .github/workflows/protected.yml (#4660, #4672, #9386): preserves the required check name,
// fail-closed aggregation across 6 shards, base-branch suite/integrity guards (#1644, #1647, #1786, #498),
// pull_request-only trigger, pinned SHAs, persist-credentials: false, least-privilege permissions, and
// script-injection hygiene.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(`${ROOT}.github/workflows/protected.yml`, 'utf8').replaceAll('\r\n', '\n');

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?$/;

function topLevelBlock(key: string): string {
  const start = workflow.search(new RegExp(`^${key}:`, 'm'));
  expect(start, `top-level ${key}: block must exist`).toBeGreaterThan(-1);
  const rest = workflow.slice(start);
  const next = rest.slice(1).search(/\n[A-Za-z][\w-]*:/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function jobBlock(id: string): string {
  const marker = `\n  ${id}:\n`;
  const start = workflow.indexOf(marker);
  expect(start, `job ${id} must exist`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function jobSteps(jobId: string): string[] {
  const job = jobBlock(jobId);
  const stepsMatch = /\n( +)steps:\n/.exec(job);
  if (!stepsMatch?.[1]) return [];
  const stepsKeyIndent = stepsMatch[1].length;
  const afterSteps = job.slice(stepsMatch.index + stepsMatch[0].length);
  const lines = afterSteps.split('\n');
  const steps: string[] = [];
  let stepIndent: number | null = null;
  let current: string[] = [];

  for (const line of lines) {
    if (line.trim() !== '') {
      const indent = /^\s*/.exec(line)?.[0]?.length ?? 0;
      if (indent <= stepsKeyIndent) break;
      if (stepIndent === null && /^\s*-\s+/.test(line)) {
        stepIndent = indent;
      }
      if (stepIndent !== null && indent === stepIndent && line.slice(stepIndent).startsWith('- ')) {
        if (current.length > 0) steps.push(current.join('\n'));
        current = [line];
        continue;
      }
    }
    if (current.length > 0) current.push(line);
  }
  if (current.length > 0) steps.push(current.join('\n'));
  return steps;
}

/** Scan all `run:` steps (inline and YAML block scalars) for `${{ ... }}` script-injection expressions. */
function findRunInterpolations(yamlText: string): Array<{ line: number; text: string }> {
  const findings: Array<{ line: number; text: string }> = [];
  const lines = yamlText.replaceAll('\r\n', '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(-\s+)?run:\s*(.*)$/.exec(lines[i] ?? '');
    if (!m) continue;
    // Track the `run:` key column, not the list hyphen column, so sibling step keys terminate `- run: |`.
    const baseIndent = (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
    const header = (m[3] ?? '').trim();
    const isBlockScalar = header === '' || BLOCK_SCALAR_HEADER_RE.test(header);
    if (!isBlockScalar) {
      if (header.includes('${{')) {
        findings.push({ line: i + 1, text: header });
      }
      continue;
    }
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j] ?? '';
      if (line.trim() === '') continue;
      const indent = /^\s*/.exec(line)?.[0]?.length ?? 0;
      if (indent <= baseIndent) break;
      if (line.includes('${{')) {
        findings.push({ line: j + 1, text: line.trim() });
      }
    }
    i = j - 1;
  }
  return findings;
}

describe('.github/workflows/protected.yml sharding and security guards (#4660)', () => {
  it('defines detect (without postgres), 6 parallel invariant-shard runners, and fail-closed invariant aggregator', () => {
    const detect = jobBlock('detect');
    expect(detect).toContain('name: Detect protected paths (from base)');
    expect(detect).toContain('timeout-minutes: 5');
    expect(detect).not.toMatch(/^\s+services:/m);
    expect(detect).not.toMatch(/^\s+image:\s*postgres/m);
    expect(detect).toContain('outputs:\n      protected: ${{ steps.detect.outputs.protected }}');
    expect(detect).toContain('git show "$BASE_SHA:tools/ci/protected-paths.mjs"');
    expect(detect).toContain('No committed node_modules');

    const shard = jobBlock('invariant-shard');
    expect(shard).toContain('name: Invariant suite (from base, shard ${{ matrix.shard }} of 6)');
    expect(shard).toContain('needs: [detect]');
    expect(shard).toContain("if: needs.detect.outputs.protected == 'true'");
    expect(shard).toContain('timeout-minutes: 30');
    expect(shard).toContain('fail-fast: false');
    expect(shard).toContain('shard: [1, 2, 3, 4, 5, 6]');
    expect(shard).not.toContain('steps.detect.outputs.protected');
    expect(shard).toContain('image: mirror.gcr.io/library/postgres:17@sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3');
    expect(shard).toContain('Take the invariant suite from the base branch');
    expect(shard).toContain('The base suite is still on disk after the install');
    expect(shard).toContain('Keep the database log short');
    expect(shard).toContain('SHARD: ${{ matrix.shard }}');
    expect(shard).toContain('--config vitest.invariant.config.ts --shard="${SHARD}/6"');
    expect(shard).toContain('Fail if any invariant test was skipped');
    expect(shard).toContain('r.numPassedTests === 0 || skipped > 0 || r.numPassedTests !== r.numTotalTests');
    expect(shard).toContain("if: ${{ !cancelled() && steps.take.outcome == 'success' }}");
    expect(shard).toContain('The base suite is still on disk after the run');
    expect(shard).toContain('Report the failed tests');
    expect(shard).toContain('git show "$BASE_SHA:tools/ci/invariant-summary.mjs"');

    const gate = jobBlock('invariant');
    expect(gate).toContain('name: Invariant suite (from base)');
    expect(gate).toContain('needs: [detect, invariant-shard]');
    expect(gate).toContain('if: always()');
    expect(gate).toContain('timeout-minutes: 5');
    expect(gate).toContain('DETECT: ${{ needs.detect.result }}');
    expect(gate).toContain('PROTECTED: ${{ needs.detect.outputs.protected }}');
    expect(gate).toContain('SHARDS: ${{ needs.invariant-shard.result }}');
    expect(gate).toMatch(
      /test "\$DETECT" = "success"[\s\S]*if \[ "\$PROTECTED" = "false" \]; then[\s\S]*test "\$SHARDS" = "skipped" \|\| test "\$SHARDS" = "success"[\s\S]*elif \[ "\$PROTECTED" = "true" \]; then[\s\S]*test "\$SHARDS" = "success"[\s\S]*else[\s\S]*exit 1[\s\S]*fi/,
    );
  });

  it('restricts trigger to pull_request, pins actions, enforces persist-credentials: false, keeps least-privilege permissions, and never interpolates ${{ }} inside run:', () => {
    const onBlock = topLevelBlock('on');
    expect(onBlock).toMatch(/^on:\n {2}pull_request:\s*(?:\n|$)/);
    expect(onBlock).not.toContain('pull_request_target');
    const triggers = [...onBlock.matchAll(/^ {2}([A-Za-z_][\w-]*):/gm)].map((m) => m[1]);
    expect(triggers).toEqual(['pull_request']);
    expect(workflow).not.toMatch(/^\s*pull_request_target\s*:/m);
    expect(workflow).not.toMatch(/^on:\s*pull_request_target\b/m);

    expect(workflow).toMatch(/\npermissions:\n {2}contents: read\n/);
    for (const id of ['detect', 'invariant-shard', 'invariant']) {
      expect(jobBlock(id), `job ${id} must not override top-level permissions`).not.toMatch(/^\s*permissions:/m);
    }

    const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThanOrEqual(4);
    for (const ref of uses) {
      expect(ref, `action ref must be pinned to 40-char SHA: ${ref}`).toMatch(/@[0-9a-f]{40}$/);
    }

    const allSteps = ['detect', 'invariant-shard', 'invariant', 'security-review'].flatMap((id) => jobSteps(id));
    const checkoutSteps = allSteps.filter((step) => /^\s*(?:-\s+)?uses:\s*actions\/checkout(?:@|\s|$)/m.test(step));
    const checkoutMentions = (workflow.match(/actions\/checkout/g) ?? []).length;
    expect(checkoutSteps.length).toBeGreaterThanOrEqual(3);
    expect(checkoutSteps.length).toBe(checkoutMentions);
    for (const step of checkoutSteps) {
      expect(step, `actions/checkout step must set with:\n${step}`).toMatch(/^\s+with:(?:\s+#.*)?$/m);
      expect(step, `actions/checkout step must disable credential persistence:\n${step}`).toMatch(
        /^\s+persist-credentials:\s*false(?:\s+#.*)?$/m,
      );
    }

    expect(findRunInterpolations(workflow)).toEqual([]);
  });

  it('parses YAML block-scalar indicators, trailing comments, and `- run:` sibling-key indentation cleanly (#4672)', () => {
    const cleanStepWithSibling = [
      'steps:',
      '  - run: |+ # keep trailing newlines',
      '      echo "safe"',
      '',
      '      echo "still inside block"',
      '    if: ${{ always() }}',
      '    env:',
      '      SHA: ${{ github.sha }}',
      '  - name: next step',
      '    run: >-',
      '      echo "also safe"',
    ].join('\n');
    expect(findRunInterpolations(cleanStepWithSibling)).toEqual([]);

    const injectedScalars = [
      'steps:',
      '  - run: |+ # comment on block scalar',
      '      echo "${{ github.event.pull_request.title }}"',
      '    env:',
      '      SAFE_SIBLING: ${{ github.sha }}',
      '  - name: folded chomped',
      '    run: >-',
      '      echo "${{ github.head_ref }}"',
      '  - name: folded keep with comment',
      '    run: >+ # note',
      '      echo "${{ github.event.comment.body }}"',
      '  - name: literal strip with comment',
      '    run: |- # note',
      '      echo "${{ github.actor }}"',
      '  - name: inline run',
      '    run: echo "${{ github.ref_name }}"',
    ].join('\n');
    expect(findRunInterpolations(injectedScalars)).toEqual([
      { line: 3, text: 'echo "${{ github.event.pull_request.title }}"' },
      { line: 8, text: 'echo "${{ github.head_ref }}"' },
      { line: 11, text: 'echo "${{ github.event.comment.body }}"' },
      { line: 14, text: 'echo "${{ github.actor }}"' },
      { line: 16, text: 'echo "${{ github.ref_name }}"' },
    ]);
  });
});
