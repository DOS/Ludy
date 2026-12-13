// SPDX-License-Identifier: AGPL-3.0-only
// Two-way check between module manifests' data classes and the PDPL personal-data registry (#923, #6736).
// personalDataManifestProblems() is pure: manifest-personal-data.test.ts runs it against the real manifests and
// planted mismatches, and manifest.db.test.ts runs it inside the catalog-backed manifest suite.
import {
  PERSONAL_DATA_CLASSES,
  type PersonalDataColumn,
  type PersonalDataHandling,
  type PersonalDataKind,
} from '@ludy/kernel';
import type { DataClass } from '@ludy/kernel-contract';
import type { Manifests } from './manifest-permissions.ts';

// What the PDPL registry's kinds allow as a column's class (#923): personal data the registry erases or keeps is never
// internal. The handlings for data that is not a person's (the org's own identity, a keyed hash, a name that only looks
// personal) leave the class free.
export const CLASS_OF_KIND: Record<PersonalDataKind, readonly DataClass[]> = {
  email: ['contact'],
  phone: ['contact'],
  address: ['contact'],
  email_list: ['contact'],
  name: ['pii'],
  tax_code: ['national_id', 'national_id_if_individual'],
  // Free text a person wrote (a note's body, #1678), or optional free-text contact fields (job_title, website, #6495).
  free_text: ['pii', 'contact'],
  // A bank account number (#2402).
  account_number: ['payment'],
  national_id: ['national_id'],
  other: ['pii', 'contact', 'payment', 'national_id', 'national_id_if_individual', 'sensitive'],
};

const PERSONAL_HANDLINGS: readonly PersonalDataHandling[] = ['erase', 'keep_legal', 'keep_record'];
const PERSONAL_CLASS_SET: ReadonlySet<string> = new Set(PERSONAL_DATA_CLASSES);

export interface ClassifiedColumn {
  cls: DataClass;
  file: string;
}

export interface PersonalDataRegistryView {
  columns: Readonly<Record<string, PersonalDataColumn>>;
  sealed: Readonly<Record<string, { handling: 'shred'; reason: string }>>;
  pending: Readonly<Record<string, string>>;
  exempt: Readonly<Record<string, { reason: string }>>;
  reverseCheckSchemas: readonly string[];
}

// schema.table.column -> class, from every manifest.
export function classifiedColumns(manifests: Manifests): Map<string, ClassifiedColumn> {
  const out = new Map<string, ClassifiedColumn>();
  for (const { manifest, file } of Object.values(manifests)) {
    for (const [schema, tables] of Object.entries(manifest.tables)) {
      for (const [table, cols] of Object.entries(tables)) {
        for (const [col, cls] of Object.entries(cols)) out.set(`${schema}.${table}.${col}`, { cls, file });
      }
    }
  }
  return out;
}

export function personalDataManifestProblems(
  known: ReadonlyMap<string, ClassifiedColumn>,
  registry: PersonalDataRegistryView,
): string[] {
  const problems: string[] = [];

  // 1. Forward check (#923): every column the registry erases or keeps has a matching personal class in its manifest.
  for (const [key, entry] of Object.entries(registry.columns)) {
    const cls = known.get(key)?.cls;
    if (!cls) continue; // A missing column fails the registry's own invariant test.
    const handlings = [entry.handling, ...(entry.override ? [entry.override.handling] : [])];
    if (!handlings.some((h) => PERSONAL_HANDLINGS.includes(h))) continue;
    if (!CLASS_OF_KIND[entry.kind].includes(cls)) {
      problems.push(
        `${key}: ${cls}, but the registry holds it as ${entry.kind} (${entry.handling}); expected ${CLASS_OF_KIND[entry.kind].join(' or ')}`,
      );
    }
  }

  // 2. Reverse check (#6736): every column with a personal class in an enforced schema is registered, sealed, pending,
  // or explicitly exempted with a written reason.
  const enforcedSchemas = new Set(registry.reverseCheckSchemas);
  for (const [key, { cls, file }] of known.entries()) {
    const schema = key.split('.')[0] ?? '';
    if (!enforcedSchemas.has(schema)) continue;
    if (!PERSONAL_CLASS_SET.has(cls)) continue;
    if (
      Object.hasOwn(registry.columns, key) ||
      Object.hasOwn(registry.sealed, key) ||
      Object.hasOwn(registry.pending, key) ||
      Object.hasOwn(registry.exempt, key)
    ) {
      continue;
    }
    problems.push(
      `${key} (${cls}, ${file}): classified as personal data in the manifest, but not in PERSONAL_DATA_COLUMNS, SEALED_COLUMNS, PERSONAL_DATA_PENDING, or PERSONAL_DATA_EXEMPT_COLUMNS`,
    );
  }

  // 3. Exemption hygiene (#6736): every exemption has a non-trivial reason, does not duplicate a registered/sealed/pending
  // column, and refers to an existing column that still carries a personal class in its manifest.
  for (const [key, entry] of Object.entries(registry.exempt)) {
    if (entry.reason.trim().length <= 10) {
      problems.push(`${key}: PERSONAL_DATA_EXEMPT_COLUMNS entry needs a clear one-line reason`);
    }
    if (Object.hasOwn(registry.columns, key)) {
      problems.push(`${key}: listed in both PERSONAL_DATA_EXEMPT_COLUMNS and PERSONAL_DATA_COLUMNS; remove the exemption`);
    }
    if (Object.hasOwn(registry.sealed, key)) {
      problems.push(`${key}: listed in both PERSONAL_DATA_EXEMPT_COLUMNS and SEALED_COLUMNS; remove the exemption`);
    }
    if (Object.hasOwn(registry.pending, key)) {
      problems.push(`${key}: listed in both PERSONAL_DATA_EXEMPT_COLUMNS and PERSONAL_DATA_PENDING; remove the exemption`);
    }
    const found = known.get(key);
    if (!found) {
      problems.push(`${key}: listed in PERSONAL_DATA_EXEMPT_COLUMNS, but no module manifest declares this column; remove the stale exemption`);
    } else if (!PERSONAL_CLASS_SET.has(found.cls)) {
      problems.push(
        `${key}: listed in PERSONAL_DATA_EXEMPT_COLUMNS, but its manifest class is ${found.cls} (not a personal data class); remove the stale exemption`,
      );
    }
  }

  return problems;
}
