// SPDX-License-Identifier: AGPL-3.0-only
// Public quote optional line items and direct customer self-accept with Dy wake (#9750, docs/plan/crm-quotes.md §8, §10 QT-8/O1)
// on PostgreSQL 17 with strict T10 split-role isolation (`ludy_app` for user/public calls, `ludy_worker` for system finalization):
//   - draft optional/selected flags, mandatory-line CHECK and selected-only decimal.js totals;
//   - POST /api/quote/accept headers (no-referrer, no-store), rate limits, body size cap, strict schema;
//   - atomic ludy_crm.quote_link_accept(...) toggling optional lines, locking accepted_line_nos and server-recomputed NUMERIC totals
//     without mutating ludy_crm.quote_line, single-use vs Idempotency-Key replay, 409/410/422 refusals, erased party & org_app_on gates;
//   - worker Runtime.execute('crm.quote.public_accept_finalize') creating frozen sales_order (`accepted_via = 'public_link'`)
//     with selected lines only even with AI/wake off, and enqueuing zero-PII `engage.quote_accepted` Dy wake when grants exist;
//   - quote_guard + column privilege checks preventing non-system mutation of self-accept columns or manual acceptedVia='public_link'.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CRM_QUOTE_ACCEPTED_WAKE_TYPE,
  CRM_QUOTE_SELF_ACCEPTED_EVENT,
  vietnamToday,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDocument,
  type QuoteLinkCreated,
  type QuoteSent,
  type SalesOrder,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { sweepPendingQuoteSelfAccepts } from '../src/crm-worker.ts';
import { finalizeQuoteSelfAcceptAndWake } from '../src/mcp-wake-quote.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { quoteAcceptPublic, quoteView } from '../src/quote-link.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SIGNER_CANARY = 'Nguyễn Văn Ký Tự Chấp Nhận 9750';
const NOTE_CANARY = 'Giao hàng sáng thứ 2 tại kho Q7 nhé';

const mandatoryLine = (over: Record<string, unknown> = {}) => ({
  kind: 'item' as const,
  description: 'Gói kế toán năm',
  unit: 'gói',
  quantity: '2',
  unitPrice: '1500000',
  vatRate: '10%',
  ...over,
});

const optionalSelectedLine = (over: Record<string, unknown> = {}) => ({
  kind: 'item' as const,
  description: 'Thiết lập hóa đơn điện tử',
  unit: 'gói',
  quantity: '1',
  unitPrice: '1000000',
  vatRate: '10%',
  optional: true,
  selected: true,
  ...over,
});

const optionalUnselectedLine = (over: Record<string, unknown> = {}) => ({
  kind: 'item' as const,
  description: 'Đào tạo tại văn phòng',
  unit: 'buổi',
  quantity: '1',
  unitPrice: '2000000',
  vatRate: '10%',
  optional: true,
  selected: false,
  ...over,
});

suite('crm public quote optional items and customer self-accept on PostgreSQL (#9750)', () => {
  const dbName = `ludy_test_crm_quote_self_accept_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@quote-self-accept.test`,
      name: null,
    });

  async function setupOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]),
    );
    let taxSeq = 0;
    const party = (name: string) =>
      admin((c) =>
        c
          .query<{ id: string }>(
            "INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, $2, 'organization', $3, '12 Lê Lợi, Q1') RETURNING id",
            [orgId, name, String(3123456000 + ++taxSeq)],
          )
          .then((r) => r.rows[0]!.id),
      );
    const exec = <T>(user: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) =>
      rt.query<T>(command, input, { actor: asUser(user), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const newDeal = (partyId: string) =>
      exec<Deal>(member, 'crm.deal.create', {
        partyId,
        title: 'Gói kế toán trọn gói',
        amount: '15000000',
        expectedClose: '2026-12-31',
      });
    const makeSentWithLink = async (lines: unknown[]) => {
      const partyId = await party('Công ty Khách Hàng ABC');
      const deal = await newDeal(partyId);
      const q0 = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines: [] });
      const draft = await exec<Quote>(member, 'crm.quote.save', { quoteId: q0.id, version: q0.version, lines });
      const { quote } = await exec<QuoteSent>(member, 'crm.quote.send', {
        quoteId: draft.id,
        version: draft.version,
        via: 'link',
      });
      const link = await exec<QuoteLinkCreated>(member, 'crm.quote.create_link', { quoteId: quote.id });
      return { partyId, deal, draft, quote, link };
    };
    const companyGrantWithWake = async (scopes: string[] = ['ludy.read', 'ludy.engage.write']) => {
      const grantId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
          [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes],
        ),
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await exec(owner, 'kernel.mcp.wake.set', {
        grantId,
        url: 'https://hooks.example.com/ludy',
        credential: made.credential,
        schedule: 'off',
        enabled: true,
      });
      return grantId;
    };
    return { orgId, owner, member, party, exec, query, newDeal, makeSentWithLink, companyGrantWithWake };
  }

  function makeHttp(options: { ipPerMinute?: number; tokenPerMinute?: number } = {}) {
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      WEB_DIST: '/nonexistent',
      BRAND_NAME: 'Ludy',
    });
    const fakeAuth: AuthUser = {
      userId: randomUUID(),
      email: 'u@example.com',
      name: null,
      aal: 'aal1',
      sessionId: randomUUID(),
      mfaAt: null,
    };
    const store = { put: async () => '', get: async () => new Uint8Array(), delete: async () => undefined } as unknown as BlobStore;
    return createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: async () => fakeAuth,
      pool: appPool,
      aiEnabled: false,
      quoteAcceptLimit: new RateLimiter({ perMinute: options.ipPerMinute ?? 100 }),
      quoteAcceptTokenLimit: new RateLimiter({ perMinute: options.tokenPerMinute ?? 100 }),
    });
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
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves optional/selected lines with selected-only decimal totals, refuses unselected mandatory lines, and preserves flags on revision', async () => {
    const o = await setupOrg();
    const partyId = await o.party('Công ty Tùy Chọn');
    const deal = await o.newDeal(partyId);
    const q0 = await o.exec<Quote>(o.member, 'crm.quote.save', { dealId: deal.id, lines: [] });

    // Refuses mandatory line with selected: false (contract validation).
    await expect(
      o.exec(o.member, 'crm.quote.save', {
        quoteId: q0.id,
        version: q0.version,
        lines: [mandatoryLine({ optional: false, selected: false })],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Refuses sending a quote where only unselected optional lines exist (selected total = 0).
    const allUnselected = await o.exec<Quote>(o.member, 'crm.quote.save', {
      quoteId: q0.id,
      version: q0.version,
      lines: [optionalUnselectedLine()],
    });
    expect(allUnselected.total).toBe('0');
    await expect(
      o.exec(o.member, 'crm.quote.send', { quoteId: allUnselected.id, version: allUnselected.version, via: 'link' }),
    ).rejects.toMatchObject({ code: 'QUOTE_NOT_SENDABLE' });

    // Mandatory (3,000,000 + 300,000 VAT) + optional selected (1,000,000 + 100,000 VAT) + optional unselected (2,000,000 excluded).
    const saved = await o.exec<Quote>(o.member, 'crm.quote.save', {
      quoteId: allUnselected.id,
      version: allUnselected.version,
      lines: [mandatoryLine(), optionalSelectedLine(), optionalUnselectedLine(), { kind: 'text', description: 'Lưu ý giao hàng' }],
    });
    expect(saved.subtotal).toBe('4000000');
    expect(saved.vatAmount).toBe('400000');
    expect(saved.total).toBe('4400000');
    expect(saved.lines.map((l) => [l.lineNo, l.optional, l.selected])).toEqual([
      [1, false, true],
      [2, true, true],
      [3, true, false],
      [4, false, true],
    ]);

    // Send and revise: optional/selected flags carry forward into revision 2.
    const { quote: sent } = await o.exec<QuoteSent>(o.member, 'crm.quote.send', {
      quoteId: saved.id,
      version: saved.version,
      via: 'link',
    });
    const rev = await o.exec<Quote>(o.member, 'crm.quote.revise', { quoteId: sent.id });
    expect(rev.lines.map((l) => [l.lineNo, l.optional, l.selected])).toEqual([
      [1, false, true],
      [2, true, true],
      [3, true, false],
      [4, false, true],
    ]);
    expect(rev.total).toBe('4400000');
  });

  it('self-accepts via POST /api/quote/accept with toggled optional lines, recomputes server NUMERIC totals, finalizes sales_order with AI off, and dispatches zero-PII Dy wake', async () => {
    const o = await setupOrg();
    const { quote, link } = await o.makeSentWithLink([
      mandatoryLine(), // line 1: 3,000,000 + 300,000 VAT (mandatory)
      optionalSelectedLine(), // line 2: 1,000,000 + 100,000 VAT (optional, initially selected -> customer deselects)
      optionalUnselectedLine(), // line 3: 2,000,000 + 200,000 VAT (optional, initially unselected -> customer selects)
      { kind: 'text', description: 'Bảo hành 12 tháng' }, // line 4: text
    ]);

    const viewBefore = (await quoteView(rt, { token: link.token })) as QuoteDocument;
    expect(viewBefore.canSelfAccept).toBe(true);
    expect(viewBefore.acceptedByName).toBeNull();
    expect(viewBefore.lines.map((l) => [l.lineNo, l.optional, l.selected])).toEqual([
      [1, false, true],
      [2, true, true],
      [3, true, false],
      [4, false, true],
    ]);

    // HTTP POST /api/quote/accept with extra tampered `total` is refused (strict schema -> 422).
    const http = makeHttp();
    const tampered = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: link.token,
        selectedLineNos: [1, 3],
        acceptedByName: SIGNER_CANARY,
        total: '1',
      }),
    });
    expect(tampered.status).toBe(422);
    expect(tampered.headers.get('referrer-policy')).toBe('no-referrer');
    expect(tampered.headers.get('cache-control')).toBe('no-store');

    // Valid customer self-accept toggling optional lines: selects [1, 3] (5,000,000 + 500,000 VAT = 5,500,000).
    const idemId = randomUUID();
    const acceptedRes = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemId },
      body: JSON.stringify({
        token: link.token,
        selectedLineNos: [3, 1],
        acceptedByName: SIGNER_CANARY,
        acceptedNote: NOTE_CANARY,
      }),
    });
    expect(acceptedRes.status).toBe(200);
    expect(acceptedRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(acceptedRes.headers.get('cache-control')).toBe('no-store');
    const acceptedBody = (await acceptedRes.json()) as Record<string, unknown>;
    expect(acceptedBody).toMatchObject({
      quoteId: quote.id,
      status: 'accepted',
      subtotal: '5000000',
      vatAmount: '500000',
      total: '5500000',
      selectedLineNos: [1, 3],
      acceptedByName: SIGNER_CANARY,
      acceptedNote: NOTE_CANARY,
    });

    // Idempotent replay with the same Idempotency-Key returns 200 with identical locked totals; without it returns 409.
    const replaySame = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idemId },
      body: JSON.stringify({ token: link.token, selectedLineNos: [1], acceptedByName: 'Other Name' }),
    });
    expect(replaySame.status).toBe(200);
    expect(await replaySame.json()).toMatchObject({ total: '5500000', selectedLineNos: [1, 3], acceptedByName: SIGNER_CANARY });

    const replayDiff = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ token: link.token, selectedLineNos: [1, 3], acceptedByName: SIGNER_CANARY }),
    });
    expect(replayDiff.status).toBe(409);
    expect(await replayDiff.json()).toMatchObject({ code: 'QUOTE_ALREADY_ACCEPTED' });

    // ludy_crm.quote_line itself was never mutated; effective selection comes from quote.accepted_line_nos.
    const rawLines = await admin((c) =>
      c.query<{ line_no: number; selected: boolean }>(
        'SELECT line_no, selected FROM ludy_crm.quote_line WHERE org_id = $1 AND quote_id = $2 ORDER BY line_no',
        [o.orgId, quote.id],
      ),
    );
    expect(rawLines.rows.map((r) => [r.line_no, r.selected])).toEqual([
      [1, true],
      [2, true],
      [3, false],
      [4, true],
    ]);

    // Public quoteView and internal crm.quote.get both reflect effective selected lines & acceptance metadata.
    const viewAfter = (await quoteView(rt, { token: link.token })) as QuoteDocument;
    expect(viewAfter).toMatchObject({
      status: 'accepted',
      canSelfAccept: false,
      acceptedByName: SIGNER_CANARY,
      acceptedNote: NOTE_CANARY,
    });
    expect([Number(viewAfter.subtotal), Number(viewAfter.vatAmount), Number(viewAfter.total)]).toEqual([5000000, 500000, 5500000]);
    expect(viewAfter.lines.map((l) => [l.lineNo, l.selected])).toEqual([
      [1, true],
      [2, false],
      [3, true],
      [4, true],
    ]);
    const internalQuote = await o.query<Quote>(o.member, 'crm.quote.get', { quoteId: quote.id });
    expect(internalQuote).toMatchObject({
      status: 'accepted',
      total: '5500000',
      acceptedByName: SIGNER_CANARY,
      acceptedNote: NOTE_CANARY,
      acceptedLineNos: [1, 3],
    });
    expect(internalQuote.lines.map((l) => [l.lineNo, l.selected])).toEqual([
      [1, true],
      [2, false],
      [3, true],
      [4, true],
    ]);

    // Zero-PII outbox event emitted by quote_link_accept.
    const outbox = await admin((c) =>
      c.query<{ id: string; payload: Record<string, unknown> }>(
        'SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1',
        [o.orgId, CRM_QUOTE_SELF_ACCEPTED_EVENT],
      ),
    );
    expect(outbox.rows).toHaveLength(1);
    const eventId = outbox.rows[0]!.id;
    expect(outbox.rows[0]!.payload).toEqual({
      quoteId: quote.id,
      dealId: quote.dealId,
      linkId: link.linkId,
      acceptedOn: vietnamToday(),
    });
    expect(JSON.stringify(outbox.rows[0]!.payload)).not.toContain(SIGNER_CANARY);
    expect(JSON.stringify(outbox.rows[0]!.payload)).not.toContain(NOTE_CANARY);

    // Worker finalization works 100% with AI/wake OFF (send: null) -> creates frozen sales_order with selected lines only.
    const finalizedNoAi = await finalizeQuoteSelfAcceptAndWake(
      { runtime: worker, send: null },
      { orgId: o.orgId, eventId },
    );
    expect(finalizedNoAi).toMatchObject({ createdOrder: true, dropped: false, stored: 0, handedOver: 0 });
    expect(finalizedNoAi.orderId).toBeTruthy();
    expect(finalizedNoAi.orderNumber).toMatch(/^DH-\d{4}-0001$/);

    const order = await o.query<SalesOrder>(o.member, 'crm.sales_order.get', { orderId: finalizedNoAi.orderId });
    expect(order).toMatchObject({
      quoteId: quote.id,
      acceptedVia: 'public_link',
      subtotal: '5000000',
      vatAmount: '500000',
      total: '5500000',
    });
    expect(order.lines.map((l) => [l.lineNo, l.kind, l.description])).toEqual([
      [1, 'item', 'Gói kế toán năm'],
      [3, 'item', 'Đào tạo tại văn phòng'],
      [4, 'text', 'Bảo hành 12 tháng'],
    ]);

    // With a company grant holding ludy.engage.write, re-running finalize is idempotent on the order and dispatches zero-PII Dy wake.
    const grantId = await o.companyGrantWithWake(['ludy.read', 'ludy.engage.write']);
    const sendWake = vi.fn(async () => undefined);
    const finalizedWithWake = await finalizeQuoteSelfAcceptAndWake(
      { runtime: worker, send: sendWake },
      { orgId: o.orgId, eventId },
    );
    expect(finalizedWithWake).toMatchObject({
      orderId: finalizedNoAi.orderId,
      orderNumber: finalizedNoAi.orderNumber,
      createdOrder: false,
      dropped: false,
      stored: 1,
      handedOver: 1,
    });
    expect(sendWake).toHaveBeenCalledTimes(1);

    const wakeRows = await admin((c) =>
      c.query<{ type: string; body: { data: Record<string, string> } }>(
        'SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2',
        [o.orgId, grantId],
      ),
    );
    expect(wakeRows.rows).toHaveLength(1);
    expect(wakeRows.rows[0]!.type).toBe(CRM_QUOTE_ACCEPTED_WAKE_TYPE);
    expect(wakeRows.rows[0]!.body.data).toEqual({
      quote_id: quote.id,
      deal_id: quote.dealId,
      order_id: finalizedNoAi.orderId,
      accepted_on: vietnamToday(),
    });
    const wakeSerialized = JSON.stringify(wakeRows.rows[0]!.body);
    expect(wakeSerialized).not.toContain(SIGNER_CANARY);
    expect(wakeSerialized).not.toContain(NOTE_CANARY);
    expect(wakeSerialized).not.toContain('Công ty Khách Hàng ABC');

    // Second wake run is idempotent (stored: 0).
    const repeatWake = await finalizeQuoteSelfAcceptAndWake(
      { runtime: worker, send: sendWake },
      { orgId: o.orgId, eventId },
    );
    expect(repeatWake).toMatchObject({ createdOrder: false, stored: 0, handedOver: 0 });
  });

  it('refuses mandatory-line deselection, unknown/text/duplicate lines, expired/withdrawn/revised/erased quotes, and non-system mutation', async () => {
    const o = await setupOrg();
    const { quote, link } = await o.makeSentWithLink([
      mandatoryLine(), // 1 mandatory
      optionalSelectedLine(), // 2 optional
      { kind: 'text', description: 'Ghi chú' }, // 3 text
    ]);

    // Deselecting mandatory line 1 -> 422 QUOTE_MANDATORY_LINE_REQUIRED.
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [2], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_MANDATORY_LINE_REQUIRED', status: 422 });

    // Selecting text line 3, unknown line 99, duplicate [1, 1], or empty [] -> 422.
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1, 3], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_LINE_SELECTION_INVALID', status: 422 });
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1, 99], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_LINE_SELECTION_INVALID', status: 422 });
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1, 1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_LINE_SELECTION_INVALID', status: 422 });
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_SELECTION_EMPTY', status: 422 });

    // Manual crm.quote.accept refuses acceptedVia: 'public_link'.
    await expect(
      o.exec(o.member, 'crm.quote.accept', {
        quoteId: quote.id,
        version: quote.version,
        acceptedVia: 'public_link',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Authenticated user on ludy_app cannot UPDATE self-accept columns directly (column privileges / quote_guard).
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, o.owner, o.orgId);
      await expect(
        client.query(
          "UPDATE ludy_crm.quote SET accepted_by_name = 'Spoofed' WHERE org_id = $1 AND id = $2",
          [o.orgId, quote.id],
        ),
      ).rejects.toThrow();
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    // Newer draft revision blocks accepting the older sent quote -> 410 QUOTE_WITHDRAWN.
    const rev = await o.exec<Quote>(o.member, 'crm.quote.revise', { quoteId: quote.id });
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_WITHDRAWN', status: 410 });
    await o.exec(o.member, 'crm.quote.delete_draft', { quoteId: rev.id });

    // Expired quote -> 410 QUOTE_EXPIRED.
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote SET valid_until = '2020-01-01' WHERE org_id = $1 AND id = $2", [o.orgId, quote.id]),
    );
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_EXPIRED', status: 410 });
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote SET valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 14 WHERE org_id = $1 AND id = $2", [o.orgId, quote.id]),
    );

    // Erased party -> 410 QUOTE_PARTY_ERASED.
    await admin((c) =>
      c.query('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, quote.partyId]),
    );
    await expect(
      quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_PARTY_ERASED', status: 410 });

    // Revoked link -> opaque null (404 on HTTP).
    await o.exec(o.member, 'crm.quote.revoke_link', { linkId: link.linkId });
    expect(await quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1], acceptedByName: 'Khách' })).toBeNull();

    // Declined quote -> 410 QUOTE_WITHDRAWN.
    const second = await o.makeSentWithLink([mandatoryLine()]);
    await o.exec(o.member, 'crm.quote.decline', { quoteId: second.quote.id, version: second.quote.version });
    await expect(
      quoteAcceptPublic(rt, { token: second.link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    ).rejects.toMatchObject({ code: 'QUOTE_WITHDRAWN', status: 410 });
  });

  it('enforces per-token rate limiting and body size cap on POST /api/quote/accept, and drops stale >24h wakes while still creating the sales order', async () => {
    const o = await setupOrg();
    const { link } = await o.makeSentWithLink([mandatoryLine()]);
    const http = makeHttp({ ipPerMinute: 50, tokenPerMinute: 2 });

    // Oversized body (> 4 KB) -> 413.
    const huge = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: link.token, selectedLineNos: [1], acceptedByName: 'A', acceptedNote: 'x'.repeat(5000) }),
    });
    expect(huge.status).toBe(413);

    // Per-token rate limit: 2 invalid attempts allowed, 3rd returns 429 RATE_LIMITED.
    for (let i = 0; i < 2; i += 1) {
      const r = await http.request('/api/quote/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: link.token, selectedLineNos: [99], acceptedByName: 'Khách' }),
      });
      expect(r.status).toBe(422);
    }
    const limited = await http.request('/api/quote/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: link.token, selectedLineNos: [1], acceptedByName: 'Khách' }),
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: 'RATE_LIMITED' });

    // Stale (>24h) outbox event: worker STILL creates the sales order, but drops the Dy wake.
    await quoteAcceptPublic(rt, { token: link.token, selectedLineNos: [1], acceptedByName: 'Khách Trễ' });
    const outbox = await admin((c) =>
      c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1',
        [o.orgId, CRM_QUOTE_SELF_ACCEPTED_EVENT],
      ),
    );
    const eventId = outbox.rows[0]!.id;
    await o.companyGrantWithWake(['ludy.read', 'ludy.engage.write']);
    const sendWake = vi.fn(async () => undefined);
    const done = await finalizeQuoteSelfAcceptAndWake(
      { runtime: worker, send: sendWake, now: () => new Date(Date.now() + 25 * 60 * 60 * 1000) },
      { orgId: o.orgId, eventId },
    );
    expect(done).toMatchObject({ createdOrder: true, dropped: true, stored: 0, handedOver: 0 });
    expect(done.orderId).toBeTruthy();
    expect(sendWake).not.toHaveBeenCalled();
  });

  it('recovers a self-accepted quote missing its sales order via sweepPendingQuoteSelfAccepts and stays idempotent', async () => {
    const o = await setupOrg();
    const { quote, link } = await o.makeSentWithLink([mandatoryLine(), optionalUnselectedLine()]);
    await quoteAcceptPublic(rt, {
      token: link.token,
      selectedLineNos: [1, 2],
      acceptedByName: 'Khách Khôi Phục',
    });

    // Simulate the initial notify job being skipped: quote is accepted, no sales_order yet.
    const beforeOrders = await o.query<{ items: Array<{ id: string }> }>(o.member, 'crm.sales_order.list', {});
    expect(beforeOrders.items).toHaveLength(0);

    // Recovery sweep discovers the org via worker-only definer and creates the missing frozen sales order.
    const swept = await sweepPendingQuoteSelfAccepts({ runtime: worker, workerDb });
    expect(swept.recovered).toBeGreaterThanOrEqual(1);

    const afterOrders = await o.query<{ items: Array<{ id: string; quoteId: string; total: string; acceptedVia: string | null }> }>(
      o.member,
      'crm.sales_order.list',
      {},
    );
    expect(afterOrders.items).toHaveLength(1);
    expect(afterOrders.items[0]).toMatchObject({ quoteId: quote.id, total: '5500000', acceptedVia: 'public_link' });

    // Second sweep finds nothing left to recover (idempotent).
    const second = await sweepPendingQuoteSelfAccepts({ runtime: worker, workerDb });
    expect(second.recovered).toBe(0);
  });
});
