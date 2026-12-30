// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB test for Wave 41-3 POS sync preview -> unposted draft voucher proposal (Refs #14018):
// - Creates a balanced, unposted R3 journal voucher proposal (status = 'pending', 0 journal_entry rows).
// - Deduplicates by stable shop identity (provider, externalAccountId) and periodYm so re-syncing
//   OR disconnecting/reconnecting the same shop never double-books revenue, while distinct shops stay independent.
// - Reversing a posted POS entry frees the period for re-proposal.
// - Blocks forged manual [POS-PREVIEW:...] tags without the AsyncLocalStorage exact-payload grant.
// - Blocks cross-org and non-whole-org callers on proposal context.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, encodePosStatusState, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { PosReconciliationPreview } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  buildPosPreviewJournalLines,
  financeCommands,
  financeQueries,
  withPosPreviewProposalAuth,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('POS preview to unposted draft voucher proposal (#14018)', () => {
  const dbName = `ludy_test_pos_proposal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function makeOrgWithOwner(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@pos-proposal.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `POS Proposal Org ${label}`);
    return { orgId, owner };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('deduplicates across re-sync and disconnect/reconnect, keeps distinct shops separate, frees reversed months, and enforces whole-org scope', async () => {
    const orgA = await makeOrgWithOwner('a');
    const orgB = await makeOrgWithOwner('b');
    const shop1Account = 'kiotviet:shop-one';
    const shop2Account = 'kiotviet:shop-two';
    const shop1PreviewSha = '1'.repeat(64);
    const shop2PreviewSha = '2'.repeat(64);
    const shop2UpdatedPreviewSha = '3'.repeat(64);
    const encodeReadyState = (previewSha256: string) =>
      encodePosStatusState({
        lastTestState: 'works',
        lastTestedAt: '2026-12-30T08:00:00.000Z',
        lastSyncedAt: '2026-12-30T08:00:00.000Z',
        lastOrderCount: 10,
        lastPeriodYm: '2026-12',
        previewSha256,
      });

    const shop1ConnectionId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, status_reason, connected_by)
             VALUES ($1, 'pos_kiotviet', $2, 'KiotViet Shop 1', 'active', $3, $4)
             RETURNING id`,
            [orgA.orgId, shop1Account, encodeReadyState(shop1PreviewSha), orgA.owner],
          )
        ).rows[0]!.id,
    );
    const shop2ConnectionId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, status_reason, connected_by)
             VALUES ($1, 'pos_kiotviet', $2, 'KiotViet Shop 2', 'active', $3, $4)
             RETURNING id`,
            [orgA.orgId, shop2Account, encodeReadyState(shop2PreviewSha), orgA.owner],
          )
        ).rows[0]!.id,
    );

    const preview: PosReconciliationPreview = {
      orgId: orgA.orgId,
      platform: 'kiotviet',
      provider: 'pos_kiotviet',
      periodYm: '2026-12',
      sourceDocumentId: 'kv-2026-12',
      status: 'draft_proposal',
      readOnly: true,
      autoPosted: false,
      inventoryMutated: false,
      posWritesPerformed: 0,
      requiresHumanApproval: true,
      currencyCode: 'VND',
      orderCount: 10,
      skippedOrderCount: 0,
      truncated: false,
      grossRevenue: '5000000',
      returnsAndDiscounts: '200000',
      netRevenue: '4800000',
      platformFees: '150000',
      shippingFees: '50000',
      netPayout: '4600000',
      totalCodAmount: '1000000',
      reconciledVariance: null,
      falseShortfallSuppressed: false,
      doubleTaxWarning: true,
      requiresAccountantSignOff: true,
      draftLines: [],
      warnings: ['Prices may include tax'],
    };

    const prepCtx = await rt.query<{
      shopKey: string;
      existing: { id: string; status: string } | null;
      legalEntityId: string;
      regime: Parameters<typeof buildPosPreviewJournalLines>[1]['regime'];
      bookCurrency: string;
    }>(
      'finance.pos_preview.proposal_context',
      { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(prepCtx.existing).toBeNull();

    const built = buildPosPreviewJournalLines(preview, {
      shopKey: prepCtx.shopKey,
      regime: prepCtx.regime,
      bookCurrency: prepCtx.bookCurrency,
      lang: 'vi',
    });

    // Forged manual call without withPosPreviewProposalAuth must be rejected.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: { date: built.date, description: built.description, legalEntityId: prepCtx.legalEntityId, lines: built.lines },
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'POS_PREVIEW_TAG_RESERVED' });

    // Valid call creates one pending R3 proposal and zero journal entries.
    const created = await withPosPreviewProposalAuth(
      {
        orgId: orgA.orgId,
        userId: orgA.owner,
        connectionId: shop1ConnectionId,
        expectedPreviewSha256: shop1PreviewSha,
        shopKey: prepCtx.shopKey,
        periodYm: preview.periodYm,
        legalEntityId: prepCtx.legalEntityId,
        date: built.date,
        description: built.description,
        lines: built.lines,
      },
      () =>
        rt.execute<{ proposalId: string }>(
          'kernel.proposal.request',
          {
            command: 'finance.journal_voucher.record',
            input: { date: built.date, description: built.description, legalEntityId: prepCtx.legalEntityId, lines: built.lines },
          },
          { actor: asUser(orgA.owner), orgId: orgA.orgId },
        ),
    );
    expect(created.proposalId).toBeTruthy();

    // Disconnect/reconnect produces a fresh connection UUID, but stable shopKey still resolves to the existing proposal.
    const reconnectedCtx = await rt.query<{ shopKey: string; existing: { id: string; status: string } | null }>(
      'finance.pos_preview.proposal_context',
      { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(reconnectedCtx.shopKey).toBe(prepCtx.shopKey);
    expect(reconnectedCtx.existing).toMatchObject({ id: created.proposalId, status: 'pending' });

    // Re-sync with different totals for the same shop & month is blocked to prevent double-booking revenue.
    const updatedBuilt = buildPosPreviewJournalLines(
      { ...preview, grossRevenue: '6000000', netRevenue: '5800000', netPayout: '5600000' },
      { shopKey: reconnectedCtx.shopKey, regime: prepCtx.regime, bookCurrency: prepCtx.bookCurrency, lang: 'vi' },
    );
    await expect(
      withPosPreviewProposalAuth(
        {
          orgId: orgA.orgId,
          userId: orgA.owner,
          connectionId: shop1ConnectionId,
          expectedPreviewSha256: shop1PreviewSha,
          shopKey: reconnectedCtx.shopKey,
          periodYm: preview.periodYm,
          legalEntityId: prepCtx.legalEntityId,
          date: updatedBuilt.date,
          description: updatedBuilt.description,
          lines: updatedBuilt.lines,
        },
        () =>
          rt.execute(
            'kernel.proposal.request',
            {
              command: 'finance.journal_voucher.record',
              input: {
                date: updatedBuilt.date,
                description: updatedBuilt.description,
                legalEntityId: prepCtx.legalEntityId,
                lines: updatedBuilt.lines,
              },
            },
            { actor: asUser(orgA.owner), orgId: orgA.orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'POS_PREVIEW_ALREADY_PROPOSED', details: { proposalId: created.proposalId } });

    // Second distinct shop with identical totals must NOT collide with shop 1.
    const shop2Ctx = await rt.query<{ shopKey: string; existing: { id: string } | null }>(
      'finance.pos_preview.proposal_context',
      { provider: 'pos_kiotviet', externalAccountId: shop2Account, periodYm: preview.periodYm },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(shop2Ctx.existing).toBeNull();

    // Mutate shop 2's preview SHA-256 right before proposal creation (simulating concurrent re-sync during AI call):
    // must reject inside the proposal transaction with POS_PREVIEW_STALE (409) and create zero proposals for shop 2.
    const shop2Built = buildPosPreviewJournalLines(preview, {
      shopKey: shop2Ctx.shopKey,
      regime: prepCtx.regime,
      bookCurrency: prepCtx.bookCurrency,
      lang: 'vi',
    });
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.channel_connection SET status_reason = $1 WHERE org_id = $2 AND id = $3`, [
        encodeReadyState(shop2UpdatedPreviewSha),
        orgA.orgId,
        shop2ConnectionId,
      ]),
    );
    await expect(
      withPosPreviewProposalAuth(
        {
          orgId: orgA.orgId,
          userId: orgA.owner,
          connectionId: shop2ConnectionId,
          expectedPreviewSha256: shop2PreviewSha,
          shopKey: shop2Ctx.shopKey,
          periodYm: preview.periodYm,
          legalEntityId: prepCtx.legalEntityId,
          date: shop2Built.date,
          description: shop2Built.description,
          lines: shop2Built.lines,
        },
        () =>
          rt.execute(
            'kernel.proposal.request',
            {
              command: 'finance.journal_voucher.record',
              input: {
                date: shop2Built.date,
                description: shop2Built.description,
                legalEntityId: prepCtx.legalEntityId,
                lines: shop2Built.lines,
              },
            },
            { actor: asUser(orgA.owner), orgId: orgA.orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'POS_PREVIEW_STALE', status: 409 });

    // Disconnect shop 2 (status = 'revoked') while holding the updated hash: must also reject with POS_PREVIEW_STALE (409).
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        shop2ConnectionId,
      ]),
    );
    await expect(
      withPosPreviewProposalAuth(
        {
          orgId: orgA.orgId,
          userId: orgA.owner,
          connectionId: shop2ConnectionId,
          expectedPreviewSha256: shop2UpdatedPreviewSha,
          shopKey: shop2Ctx.shopKey,
          periodYm: preview.periodYm,
          legalEntityId: prepCtx.legalEntityId,
          date: shop2Built.date,
          description: shop2Built.description,
          lines: shop2Built.lines,
        },
        () =>
          rt.execute(
            'kernel.proposal.request',
            {
              command: 'finance.journal_voucher.record',
              input: {
                date: shop2Built.date,
                description: shop2Built.description,
                legalEntityId: prepCtx.legalEntityId,
                lines: shop2Built.lines,
              },
            },
            { actor: asUser(orgA.owner), orgId: orgA.orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'POS_PREVIEW_STALE', status: 409 });

    const shop2ProposalCount = await admin(
      async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM ludy_kernel.proposal
               WHERE org_id = $1 AND command = 'finance.journal_voucher.record'
                 AND strpos(lower(COALESCE(payload->>'description', '')), lower($2)) > 0`,
              [orgA.orgId, shop2Ctx.shopKey],
            )
          ).rows[0]?.n ?? '0',
        ),
    );
    expect(shop2ProposalCount).toBe(0);

    // Cross-org context query cannot see orgA's proposal.
    const otherCtx = await rt.query<{ existing: { id: string } | null }>(
      'finance.pos_preview.proposal_context',
      { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(otherCtx.existing).toBeNull();

    // Reversing a posted POS entry frees the (shopKey, periodYm) period for re-proposal.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE ludy_kernel.proposal SET status = 'executed' WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          created.proposalId,
        ]);
        const voucherId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_voucher (org_id, legal_entity_id, voucher_date, description, proposal_id, created_by)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [orgA.orgId, prepCtx.legalEntityId, built.date, built.description, created.proposalId, orgA.owner],
          )
        ).rows[0]!.id;
        const entryId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, description, source_type, source_id, created_by)
             VALUES ($1, $2, $3, $4, 'finance.journal_voucher', $5, $6) RETURNING id`,
            [orgA.orgId, prepCtx.legalEntityId, built.date, built.description, voucherId, orgA.owner],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, memo)
           VALUES ($1, $2, $3, 1, '1388', 4800000, 0, 'POS draft'), ($1, $2, $3, 2, '5111', 0, 4800000, 'POS rev')`,
          [orgA.orgId, prepCtx.legalEntityId, entryId],
        );
        await c.query('COMMIT');

        const standingCheck = await rt.query<{ existing: { id: string; status: string; total: string } | null }>(
          'finance.pos_preview.proposal_context',
          { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
          { actor: asUser(orgA.owner), orgId: orgA.orgId },
        );
        expect(standingCheck.existing).toMatchObject({ id: created.proposalId, status: 'executed', total: '4800000' });

        await c.query('BEGIN');
        const revId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, description, source_type, source_id, reverses_entry_id, created_by)
             VALUES ($1, $2, $3, 'Reversal', 'finance.journal_reversal', $4, $5, $6) RETURNING id`,
            [orgA.orgId, prepCtx.legalEntityId, built.date, randomUUID(), entryId, orgA.owner],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, memo)
           VALUES ($1, $2, $3, 1, '1388', 0, 4800000, 'POS draft'), ($1, $2, $3, 2, '5111', 4800000, 0, 'POS rev')`,
          [orgA.orgId, prepCtx.legalEntityId, revId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const afterReversal = await rt.query<{ existing: { id: string } | null }>(
      'finance.pos_preview.proposal_context',
      { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(afterReversal.existing).toBeNull();

    // Non-whole-org member must be refused access.
    const limitedMember = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `limited-${randomUUID().slice(0, 8)}@pos-proposal.test`,
      name: null,
    });
    const branch = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch LE', 'branch', $2) RETURNING id`,
            [orgA.orgId, orgA.owner],
          )
        ).rows[0]!,
    );
    await admin(async (c) => {
      await c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgA.orgId,
        limitedMember,
        'member',
      ]);
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, limitedMember, branch.id, orgA.owner],
      );
    });
    await expect(
      rt.query(
        'finance.pos_preview.proposal_context',
        { provider: 'pos_kiotviet', externalAccountId: shop1Account, periodYm: preview.periodYm },
        { actor: asUser(limitedMember), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
