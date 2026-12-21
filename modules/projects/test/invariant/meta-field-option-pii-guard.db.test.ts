// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for org meta field option key PII guard (#9523, Refs #9476).
// Verifies Runtime.execute() command paths (projects.meta_field.create and projects.meta_field.update) reject
// PII-like option keys with META_FIELD_VALUE_INVALID (422) while preserving clean keys and PDPL-erasable labels.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ProjectMetaFieldMutateResult, ProjectMetaFieldsListResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('projects meta field option key PII guard DB invariants (#9523)', () => {
  const dbName = `ludy_test_proj_opt_pii_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let appPool: Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const manifests = [kernelManifest.tables, projectsManifest.tables];
    db = createDb(appPool);
    rt = new Runtime(db, { manifests, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('rejects PII option keys on projects.meta_field.create and projects.meta_field.update while keeping clean keys', async () => {
    const email = `mf-opt-pii-${randomUUID().slice(0, 8)}@projects-inv.test`;
    const ownerId = await upsertIdentity(db, {
      issuer: 'crove-auth',
      subject: randomUUID(),
      email,
      name: 'Meta PII Owner',
    });
    const org = await createOrg(rt, asUser(ownerId), 'Meta Option PII Invariant Org');

    const exec = <T>(command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(ownerId), orgId: org.orgId, idempotencyKey: randomUUID() });
    const query = <T>(name: string, input: unknown = {}) =>
      rt.query<T>(name, input, { actor: asUser(ownerId), orgId: org.orgId });

    // Field key PII rejection (existing invariant)
    await expect(
      exec('projects.meta_field.create', {
        key: 'tel_0900111222',
        label: 'Số liên hệ',
        fieldType: 'text',
      }),
    ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });

    // Select option key PII rejection on create
    for (const badOptionKey of [
      'tel-0912345678',
      'hotline-19001234',
      'hotline19001234',
      'sdt0912345678',
      '0912345678x',
      '0912_345_678',
      '84912345678',
      'user-12345678',
    ]) {
      await expect(
        exec('projects.meta_field.create', {
          label: 'Kênh hỗ trợ',
          fieldType: 'select',
          optionsJson: [
            { key: 'nhap', label: 'Nháp', colorToken: 'neutral' },
            { key: badOptionKey, label: 'Liên hệ', colorToken: 'neutral' },
          ],
        }),
      ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
    }

    // Clean option key with PII in label remains allowed so PDPL erase can redact labels
    const { field } = await exec<ProjectMetaFieldMutateResult>('projects.meta_field.create', {
      label: 'Phụ trách đối tác',
      fieldType: 'select',
      optionsJson: [{ key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' }],
    });

    // Select option key PII rejection on update (existing options stay untouched)
    for (const badOptionKey of ['0912_345_678', 'tel-0912345678', 'hotline19001234', 'sdt0912345678', '0912345678x', 'user-12345678']) {
      await expect(
        exec('projects.meta_field.update', {
          fieldId: field.id,
          optionsJson: [
            { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
            { key: badOptionKey, label: 'Số khác', colorToken: 'neutral' },
          ],
        }),
      ).rejects.toMatchObject({ code: 'META_FIELD_VALUE_INVALID', status: 422 });
    }

    const afterRejectedUpdate = await query<ProjectMetaFieldsListResult>('projects.meta_field.list', {});
    expect(afterRejectedUpdate.fields.find((f) => f.id === field.id)?.optionsJson?.map((o) => o.key)).toEqual(['alice']);

    // Clean update succeeds and only clean option keys are persisted
    await exec<ProjectMetaFieldMutateResult>('projects.meta_field.update', {
      fieldId: field.id,
      optionsJson: [
        { key: 'alice', label: 'Phụ trách bởi alice@pdpl.test', colorToken: 'label-blue' },
        { key: 'phase-2', label: 'Giai đoạn 2', colorToken: 'neutral' },
        { key: '2026-2027', label: 'Năm 2026-2027', colorToken: 'primary' },
      ],
    });

    const listed = await query<ProjectMetaFieldsListResult>('projects.meta_field.list', {});
    const persisted = listed.fields.find((f) => f.id === field.id);
    expect(persisted?.optionsJson?.map((o) => o.key)).toEqual(['alice', 'phase-2', '2026-2027']);
  });
});
