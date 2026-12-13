// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for the two-way manifest-to-registry personal-data check (#6736).
import { describe, expect, it } from 'vitest';
import {
  PERSONAL_DATA_CLASSES,
  PERSONAL_DATA_COLUMNS,
  PERSONAL_DATA_EXEMPT_COLUMNS,
  PERSONAL_DATA_PENDING,
  PERSONAL_DATA_REVERSE_CHECK_SCHEMAS,
  SEALED_COLUMNS,
} from '@ludy/kernel';
import { MODULE_MANIFESTS } from './manifest-permissions.ts';
import {
  classifiedColumns,
  personalDataManifestProblems,
  type ClassifiedColumn,
  type PersonalDataRegistryView,
} from './manifest-personal-data.ts';

function emptyRegistry(overrides: Partial<PersonalDataRegistryView> = {}): PersonalDataRegistryView {
  return {
    columns: {},
    sealed: {},
    pending: {},
    exempt: {},
    reverseCheckSchemas: ['ludy_finance'],
    ...overrides,
  };
}

describe('manifest personal-data two-way check (#6736)', () => {
  it('passes against the real module manifests and registry', () => {
    const known = classifiedColumns(MODULE_MANIFESTS);
    const problems = personalDataManifestProblems(known, {
      columns: PERSONAL_DATA_COLUMNS,
      sealed: SEALED_COLUMNS,
      pending: PERSONAL_DATA_PENDING,
      exempt: PERSONAL_DATA_EXEMPT_COLUMNS,
      reverseCheckSchemas: PERSONAL_DATA_REVERSE_CHECK_SCHEMAS,
    });
    expect(problems).toEqual([]);
  });

  it('keeps PERSONAL_DATA_EXEMPT_COLUMNS sorted alphabetically and covers finance', () => {
    const keys = Object.keys(PERSONAL_DATA_EXEMPT_COLUMNS);
    expect(keys).toEqual([...keys].sort());
    expect(keys.length).toBeGreaterThan(0);
    expect(PERSONAL_DATA_REVERSE_CHECK_SCHEMAS).toContain('ludy_finance');
  });

  it('fails when an enforced schema adds a personal-class column that is neither registered nor exempted', () => {
    for (const cls of PERSONAL_DATA_CLASSES) {
      const known = new Map<string, ClassifiedColumn>([
        ['ludy_finance.sample.untracked', { cls, file: 'modules/finance/src/manifest.ts' }],
      ]);
      const problems = personalDataManifestProblems(known, emptyRegistry());
      expect(problems, cls).toHaveLength(1);
      expect(problems[0], cls).toContain('ludy_finance.sample.untracked');
      expect(problems[0], cls).toContain('PERSONAL_DATA_EXEMPT_COLUMNS');
    }
  });

  it('allows internal and sensitive columns in enforced schemas without registration or exemption', () => {
    const known = new Map<string, ClassifiedColumn>([
      ['ludy_finance.sample.id', { cls: 'internal', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.token_envelope', { cls: 'sensitive', file: 'modules/finance/src/manifest.ts' }],
    ]);
    expect(personalDataManifestProblems(known, emptyRegistry())).toEqual([]);
  });

  it('does not fail on schemas not yet opted into reverseCheckSchemas', () => {
    const known = new Map<string, ClassifiedColumn>([
      ['ludy_crm.sample.note', { cls: 'pii', file: 'modules/crm/src/manifest.ts' }],
    ]);
    expect(personalDataManifestProblems(known, emptyRegistry())).toEqual([]);
  });

  it('accepts a personal-class column when it is in PERSONAL_DATA_COLUMNS, SEALED_COLUMNS, PERSONAL_DATA_PENDING, or PERSONAL_DATA_EXEMPT_COLUMNS', () => {
    const known = new Map<string, ClassifiedColumn>([
      ['ludy_finance.sample.registered', { cls: 'pii', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.sealed_col', { cls: 'payment', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.pending_col', { cls: 'pii', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.exempt_col', { cls: 'payment', file: 'modules/finance/src/manifest.ts' }],
    ]);
    const problems = personalDataManifestProblems(
      known,
      emptyRegistry({
        columns: {
          'ludy_finance.sample.registered': { kind: 'free_text', handling: 'erase', reason: 'Erased on request' },
        },
        sealed: {
          'ludy_finance.sample.sealed_col': { handling: 'shred', reason: 'Sealed under subject key' },
        },
        pending: {
          'ludy_finance.sample.pending_col': 'Tracked in follow-up step',
        },
        exempt: {
          'ludy_finance.sample.exempt_col': { reason: "The org's own bank account code, not personal data" },
        },
      }),
    );
    expect(problems).toEqual([]);
  });

  it('rejects exemptions with empty or trivial reasons, duplicate listings, or stale targets', () => {
    const known = new Map<string, ClassifiedColumn>([
      ['ludy_finance.sample.short_reason', { cls: 'pii', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.both_registered', { cls: 'pii', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.both_sealed', { cls: 'payment', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.both_pending', { cls: 'pii', file: 'modules/finance/src/manifest.ts' }],
      ['ludy_finance.sample.now_internal', { cls: 'internal', file: 'modules/finance/src/manifest.ts' }],
    ]);
    const problems = personalDataManifestProblems(
      known,
      emptyRegistry({
        columns: {
          'ludy_finance.sample.both_registered': { kind: 'free_text', handling: 'erase', reason: 'Erased on request' },
        },
        sealed: {
          'ludy_finance.sample.both_sealed': { handling: 'shred', reason: 'Sealed under subject key' },
        },
        pending: {
          'ludy_finance.sample.both_pending': 'Waiting for follow-up',
        },
        exempt: {
          'ludy_finance.sample.short_reason': { reason: 'ok' },
          'ludy_finance.sample.both_registered': { reason: 'Duplicate of PERSONAL_DATA_COLUMNS' },
          'ludy_finance.sample.both_sealed': { reason: 'Duplicate of SEALED_COLUMNS' },
          'ludy_finance.sample.both_pending': { reason: 'Duplicate of PERSONAL_DATA_PENDING' },
          'ludy_finance.sample.missing_col': { reason: 'Column was dropped in a later migration' },
          'ludy_finance.sample.now_internal': { reason: 'Column was reclassified to internal' },
        },
      }),
    );
    expect(problems).toHaveLength(6);
    expect(problems.some((p) => p.includes('short_reason'))).toBe(true);
    expect(problems.some((p) => p.includes('both_registered'))).toBe(true);
    expect(problems.some((p) => p.includes('both_sealed'))).toBe(true);
    expect(problems.some((p) => p.includes('both_pending'))).toBe(true);
    expect(problems.some((p) => p.includes('missing_col'))).toBe(true);
    expect(problems.some((p) => p.includes('now_internal'))).toBe(true);
  });

  it('still catches forward mismatches when a registered personal column has the wrong manifest class', () => {
    const known = new Map<string, ClassifiedColumn>([
      ['ludy_finance.sample.email', { cls: 'internal', file: 'modules/finance/src/manifest.ts' }],
    ]);
    const problems = personalDataManifestProblems(
      known,
      emptyRegistry({
        columns: {
          'ludy_finance.sample.email': { kind: 'email', handling: 'erase', reason: 'Erased on request' },
        },
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('ludy_finance.sample.email: internal');
    expect(problems[0]).toContain('expected contact');
  });
});
