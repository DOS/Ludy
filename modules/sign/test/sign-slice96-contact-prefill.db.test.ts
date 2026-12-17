// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 96 (#9614):
//   - sign.field.set persists prefillValue on text fields via ludy_sign.preserve_draft_field_text_defaults
//     (respecting ludy_sign.field_guard() with zero migrations)
//   - Explicit null or '' clears prefillValue even when another field shares the same signerId + label
//   - Omitting prefillValue (undefined) preserves existing draft text defaults for backward compatibility
//   - prefillValue on non-text fields (signature, checkbox, date, number, etc.) is rejected server-side
//   - ludy_sign.public_record_view projects persisted valueText to the signer ceremony
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  hashSigningToken,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 96 Contact Info presets & Sender Pre-Fill on PostgreSQL 17 (#9614)', () => {
  const dbName = `ludy_test_sign_s96_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s96-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's96-app-pw', ludy_worker: 's96-worker-pw' });

    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 's96-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 's96-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-s96',
      subject: 'owner-a',
      email: 'ownera@sign-s96.test',
      name: 'Owner A',
    });

    const createdOrg = await createOrg(runtime, asUser(ownerA), 'Cong ty TNHH Slice 96');
    orgA = createdOrg.orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('persists, updates, clears, preserves legacy defaults, rejects non-text prefillValue, and projects valueText in public_record_view', async () => {
    const file = await ingestPdf(ownerA, orgA, `contact-prefill-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong dich vu Slice 96', sourceFileId: file.fileId, routingMode: 'parallel' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Nguyen Van A',
        email: 'vana@sign-s96.test',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // 1. Reject prefillValue on non-text fields (signature, checkbox, date).
    for (const badType of ['signature', 'checkbox', 'date'] as const) {
      let rejected: unknown = null;
      try {
        await runtime.execute(
          'sign.field.set',
          {
            envelopeId: created.envelopeId,
            fields: [
              {
                signerId: signer.signerId,
                fieldType: badType,
                pageNumber: 1,
                xNorm: 0.1,
                yNorm: 0.1,
                wNorm: 0.2,
                hNorm: 0.05,
                required: true,
                proposedByAi: false,
                prefillValue: 'not-allowed',
              },
            ],
          },
          { actor: asUser(ownerA), orgId: orgA },
        );
      } catch (err) {
        rejected = err;
      }
      expect(rejected).toBeTruthy();
      expect((rejected as { status?: number }).status).toBe(422);
      expect(JSON.stringify((rejected as { details?: unknown }).details ?? '')).toMatch(/prefillValue/i);
    }

    // 2. Persist explicit prefillValue on text contact preset fields (with field_guard compliance).
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldKey: 'contact_full_name',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.15,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Ho ten',
            required: true,
            proposedByAi: false,
            prefillValue: '  Nguyen Van A  ',
          },
          {
            signerId: signer.signerId,
            fieldKey: 'contact_company',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.25,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Cong ty',
            required: true,
            proposedByAi: false,
            prefillValue: 'Cong ty TNHH Minh Phat',
          },
          {
            signerId: signer.signerId,
            fieldKey: 'contact_company_2',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.4,
            yNorm: 0.25,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Cong ty',
            required: false,
            proposedByAi: false,
            prefillValue: null,
          },
          {
            signerId: signer.signerId,
            fieldKey: 'sig_1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.24,
            hNorm: 0.08,
            label: 'Chu ky',
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const detail1 = await runtime.query<{
      fields: Array<{ id: string; fieldKey: string | null; valueText: string | null }>;
    }>(
      'sign.envelope.get',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail1.fields.find((f) => f.fieldKey === 'contact_full_name')?.valueText).toBe('Nguyen Van A');
    expect(detail1.fields.find((f) => f.fieldKey === 'contact_company')?.valueText).toBe('Cong ty TNHH Minh Phat');
    // Same signerId + same label ('Cong ty'), explicitly cleared with null -> stays null (fieldId-scoped).
    expect(detail1.fields.find((f) => f.fieldKey === 'contact_company_2')?.valueText).toBeNull();

    // 3. Clear contact_company via '' while preserving contact_full_name via omitted prefillValue (undefined).
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldKey: 'contact_full_name',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.15,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Ho ten',
            required: true,
            proposedByAi: false,
            // prefillValue omitted -> preserve existing draft default
          },
          {
            signerId: signer.signerId,
            fieldKey: 'contact_company',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.25,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Cong ty',
            required: false,
            proposedByAi: false,
            prefillValue: '',
          },
          {
            signerId: signer.signerId,
            fieldKey: 'contact_email',
            fieldType: 'text',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.35,
            wNorm: 0.24,
            hNorm: 0.052,
            label: 'Email',
            required: true,
            proposedByAi: false,
            prefillValue: 'vana@sign-s96.test',
          },
          {
            signerId: signer.signerId,
            fieldKey: 'sig_1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.24,
            hNorm: 0.08,
            label: 'Chu ky',
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const detail2 = await runtime.query<{
      fields: Array<{ id: string; fieldKey: string | null; valueText: string | null }>;
    }>(
      'sign.envelope.get',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail2.fields.find((f) => f.fieldKey === 'contact_full_name')?.valueText).toBe('Nguyen Van A');
    expect(detail2.fields.find((f) => f.fieldKey === 'contact_company')?.valueText).toBeNull();
    expect(detail2.fields.find((f) => f.fieldKey === 'contact_email')?.valueText).toBe('vana@sign-s96.test');

    // 4. Send envelope and verify ludy_sign.public_record_view projects valueText to the signer.
    const sent = await runtime.execute<{
      links: Array<{ signerId: string; token: string }>;
    }>(
      'sign.envelope.send',
      { envelopeId: created.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const rawToken = sent.links.find((l) => l.signerId === signer.signerId)!.token;

    const publicView = await runtime.orgless(async (db) => {
      const { rows } = await sql<{
        v: {
          state: string;
          fields: Array<{
            id: string;
            fieldKey: string | null;
            fieldType: string;
            valueText: string | null;
          }>;
        };
      }>`
        SELECT ludy_sign.public_record_view(${hashSigningToken(rawToken)}, NULL, 'Test/1.0') AS v
      `.execute(db);
      return rows[0]!.v;
    });

    expect(publicView.state).toBe('ready');
    expect(publicView.fields.find((f) => f.fieldKey === 'contact_full_name')?.valueText).toBe('Nguyen Van A');
    expect(publicView.fields.find((f) => f.fieldKey === 'contact_company')?.valueText).toBeNull();
    expect(publicView.fields.find((f) => f.fieldKey === 'contact_email')?.valueText).toBe('vana@sign-s96.test');
  });
});
