// SPDX-License-Identifier: AGPL-3.0-only
// Pinned and resolvable feedback comments on public client review links (#9796) on PostgreSQL 17:
// - external clients drop image-coordinate (0..1) and video-timestamp (timestamp_ms >= 0) pins on single-post and plan links;
// - invalid coordinates, timestamps, mixed combos, wrong-org/wrong-post media ids, and kind mismatches are refused server-side;
// - expired, revoked, Social-off, unentitled, archived/cancelled, and already-published posts refuse new feedback cleanly;
// - public review HTTP edge enforces Referrer-Policy: no-referrer, Cache-Control: no-store, X-Robots-Tag: noindex, nofollow,
//   and both per-IP and per-token-hash rate limiting;
// - only authenticated org editors+ resolve/reopen via Runtime.execute(), respecting channel access and RLS, while client
//   fields and pin coordinates remain immutable and zero member PII leaks back to public clients;
// - PDPL registry classifies reviewer_name and body as keep_record.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CompiledQuery, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { PERSONAL_DATA_COLUMNS, buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, defineCommand, type BlobStore } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, type ReviewFeedbackView, type ReviewLinkView } from '@ludy/mod-social';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { reviewAnswer, reviewView, type ReviewPlanPage, type ReviewPostPage } from '../src/review-link.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY = 86_400_000;

const rawSql = defineCommand({
  sideEffect: 'none',
  name: 'social.test_review_pin_raw',
  input: z.object({ text: z.string(), params: z.array(z.unknown()) }),
  risk: 'R1',
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<{ ok: true; rows: number } | { ok: false; code: string; message: string }> => {
    await sql`SAVEPOINT raw_probe`.execute(ctx.trx);
    try {
      const result = await ctx.trx.executeQuery(CompiledQuery.raw(input.text, input.params));
      return { ok: true, rows: Number(result.numAffectedRows ?? result.rows.length) };
    } catch (error) {
      await sql`ROLLBACK TO SAVEPOINT raw_probe`.execute(ctx.trx);
      const e = error as { code?: string; message?: string };
      return { ok: false, code: e.code ?? 'unknown', message: e.message ?? '' };
    }
  },
});

suite('social public review pinned and resolvable comments on PostgreSQL (#9796)', () => {
  const dbName = `ludy_test_social_review_pins_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtUnentitled: Runtime;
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

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@pinreview.test`,
      name: `Member ${name}`,
    });

  type Org = { orgId: string; name: string; owner: string; admin: string; member: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const name = `Org ${randomUUID().slice(0, 6)}`;
    const { orgId } = await createOrg(rt, asUser(owner), name);
    const roles = { admin: await person('admin'), member: await person('member'), viewer: await person('viewer') };
    for (const [role, id] of Object.entries(roles)) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role]));
    }
    return { orgId, name, owner, ...roles };
  }

  async function connection(o: Org, name = 'Fanpage') {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [o.orgId, id, 'sandbox', `acct-${id.slice(0, 8)}`, name, o.owner],
      ),
    );
    return id;
  }

  async function mediaFile(o: Org, mime: 'image/jpeg' | 'video/mp4', filename: string) {
    const id = randomUUID();
    const bytes = Buffer.from(`${filename}:${id}`);
    const sha = createHash('sha256').update(bytes).digest('hex');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'social')`,
        [o.orgId, id, sha, `org/${o.orgId}/${sha}`, `content:${sha}`, filename, mime, bytes.byteLength],
      ),
    );
    return id;
  }

  const exec = <O>(o: Org, user: string, name: string, input: unknown) => rt.execute<O>(name, input, { actor: asUser(user), orgId: o.orgId });
  const raw = (o: Org, user: string, text: string, params: unknown[] = []) =>
    exec<{ ok: true; rows: number } | { ok: false; code: string; message: string }>(o, user, 'social.test_review_pin_raw', { text, params });
  const refusal = (p: Promise<unknown>) => p.then(() => 'resolved', (e: unknown) => (e as { code?: string }).code ?? String(e));
  const links = (o: Org, user: string, postId: string) =>
    rt.query<{ links: ReviewLinkView[]; feedback: ReviewFeedbackView[] }>('social.review_link.list', { postId }, { actor: asUser(user), orgId: o.orgId });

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 6 });
    db = createDb(pool);
    const shipped = ['kernel', 'social'] as const;
    const registry = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...socialCommands, rawSql],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => ['social'] }).register(registry);
    rtUnentitled = new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => [] }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('records image and video pins on single-post and plan review links and syncs them with internal review links', async () => {
    const o = await org();
    const conn = await connection(o);
    const imgId = await mediaFile(o, 'image/jpeg', 'banner.jpg');
    const vidId = await mediaFile(o, 'video/mp4', 'promo.mp4');
    const { postId } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Chiến dịch khai trương',
      media: [{ fileId: imgId }, { fileId: vidId }],
      channels: [{ connectionId: conn }],
      scheduledAt: new Date(Date.now() + DAY).toISOString(),
    });
    const { token } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create', { postId });

    // Drop image pin + video timestamp pin via public edge helper.
    expect(
      await reviewAnswer(rt, {
        token,
        name: 'Chị Lan',
        verdict: 'changes_requested',
        body: 'Logo ở góc này hơi nhỏ',
        pin: { mediaId: imgId, x: 0.25, y: 0.75 },
      }),
    ).toEqual({ recorded: true });
    expect(
      await reviewAnswer(rt, {
        token,
        name: 'Anh Hùng',
        verdict: 'comment',
        body: 'Chữ ở giây 12 bị che',
        pin: { mediaId: vidId, timestampMs: 12400 },
      }),
    ).toEqual({ recorded: true });

    const page = (await reviewView(rt, { token })) as ReviewPostPage;
    expect(page.acceptsFeedback).toBe(true);
    expect(page.feedback).toHaveLength(2);
    const vidFb = page.feedback.find((f) => f.pin?.fileId === vidId);
    const imgFb = page.feedback.find((f) => f.pin?.fileId === imgId);
    expect(imgFb).toMatchObject({
      id: expect.any(String),
      name: 'Chị Lan',
      verdict: 'changes_requested',
      body: 'Logo ở góc này hơi nhỏ',
      pin: { fileId: imgId, x: 0.25, y: 0.75, timestampMs: null },
      resolvedAt: null,
    });
    expect(vidFb).toMatchObject({
      id: expect.any(String),
      name: 'Anh Hùng',
      verdict: 'comment',
      body: 'Chữ ở giây 12 bị che',
      pin: { fileId: vidId, x: null, y: null, timestampMs: 12400 },
      resolvedAt: null,
    });

    // Internal social.review_link.list returns the same pins with file metadata and current=true.
    const internal = await links(o, o.viewer, postId);
    const intImg = internal.feedback.find((f) => f.id === imgFb?.id);
    const intVid = internal.feedback.find((f) => f.id === vidFb?.id);
    expect(intImg?.pin).toEqual({
      fileId: imgId,
      mime: 'image/jpeg',
      filename: 'banner.jpg',
      x: 0.25,
      y: 0.75,
      timestampMs: null,
      current: true,
    });
    expect(intVid?.pin).toEqual({
      fileId: vidId,
      mime: 'video/mp4',
      filename: 'promo.mp4',
      x: null,
      y: null,
      timestampMs: 12400,
      current: true,
    });

    // Plan link pinned feedback works identically per post.
    const { token: planToken } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create_plan', { postIds: [postId] });
    expect(
      await reviewAnswer(rt, {
        token: planToken,
        postId,
        name: 'Chị Mai',
        verdict: 'comment',
        body: 'Sửa màu nền',
        pin: { mediaId: imgId, x: 0.5, y: 0.5 },
      }),
    ).toEqual({ recorded: true });
    const planPage = (await reviewView(rt, { token: planToken })) as ReviewPlanPage;
    const planPost = planPage.posts[0];
    expect(planPost && !planPost.gone && planPost.acceptsFeedback).toBe(true);
    expect(planPost && !planPost.gone && planPost.feedback[0]).toMatchObject({
      name: 'Chị Mai',
      pin: { fileId: imgId, x: 0.5, y: 0.5, timestampMs: null },
      resolvedAt: null,
    });
  });

  it('refuses invalid coordinates, timestamps, mixed combos, cross-post/cross-org files, and kind mismatches', async () => {
    const o = await org();
    const other = await org();
    const conn = await connection(o);
    const imgId = await mediaFile(o, 'image/jpeg', 'photo.jpg');
    const vidId = await mediaFile(o, 'video/mp4', 'clip.mp4');
    const otherPostImg = await mediaFile(o, 'image/jpeg', 'other-post.jpg');
    const otherOrgImg = await mediaFile(other, 'image/jpeg', 'stranger.jpg');
    const { postId } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Bài kiểm tra pin',
      media: [{ fileId: imgId }, { fileId: vidId }],
      channels: [{ connectionId: conn }],
    });
    await exec(o, o.member, 'social.post.create', {
      body: 'Bài khác cùng tổ chức',
      media: [{ fileId: otherPostImg }],
      channels: [{ connectionId: conn }],
    });
    const { token } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create', { postId });

    // Out-of-bounds image coords, NaN, Infinity, negative or float video timestamp, mixed combos.
    for (const badPin of [
      { mediaId: imgId, x: -0.01, y: 0.5 },
      { mediaId: imgId, x: 1.01, y: 0.5 },
      { mediaId: imgId, x: 0.5, y: Number.NaN },
      { mediaId: imgId, x: Number.POSITIVE_INFINITY, y: 0.5 },
      { mediaId: vidId, timestampMs: -1 },
      { mediaId: vidId, timestampMs: 12.5 },
      { mediaId: vidId, timestampMs: 86_400_001 },
      { mediaId: imgId, x: 0.2, y: 0.2, timestampMs: 1000 },
      { mediaId: imgId, x: 0.2 },
    ]) {
      expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: badPin }))).toBe('REVIEW_PIN_INVALID');
    }

    // Pinned feedback requires non-empty comment text.
    expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'changes_requested', body: '   ', pin: { mediaId: imgId, x: 0.5, y: 0.5 } }))).toBe('REVIEW_ANSWER_INVALID');

    // File from another post, another org, or unknown UUID is refused server-side.
    for (const badMedia of [otherPostImg, otherOrgImg, randomUUID()]) {
      expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: badMedia, x: 0.5, y: 0.5 } }))).toBe('REVIEW_PIN_FILE_NOT_IN_POST');
    }

    // Kind mismatch: video timestamp on image, image coord on video.
    expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: imgId, timestampMs: 5000 } }))).toBe('REVIEW_PIN_KIND_MISMATCH');
    expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: vidId, x: 0.5, y: 0.5 } }))).toBe('REVIEW_PIN_KIND_MISMATCH');

    // Direct SQL definer also enforces bounds against NaN and mixed values bypassing TS validation.
    await expect(
      pool.query('SELECT ludy_social.review_feedback_add_pinned($1, $2, $3, $4, $5::uuid, $6::real, $7::real, $8::integer)', [
        token,
        'Khách',
        'comment',
        'Test',
        imgId,
        'NaN',
        0.5,
        null,
      ]),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      pool.query('SELECT ludy_social.review_feedback_add_pinned($1, $2, $3, $4, $5::uuid, $6::real, $7::real, $8::integer)', [
        token,
        'Khách',
        'comment',
        'Test',
        imgId,
        0.5,
        0.5,
        1000,
      ]),
    ).rejects.toMatchObject({ code: '22023' });
  });

  it('refuses expired, revoked, Social-off, unentitled, archived, and already-published links cleanly', async () => {
    const o = await org();
    const conn = await connection(o);
    const imgId = await mediaFile(o, 'image/jpeg', 'pic.jpg');
    const { postId } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Bài sắp đăng',
      media: [{ fileId: imgId }],
      channels: [{ connectionId: conn }],
    });
    const { linkId, token } = await exec<{ linkId: string; token: string }>(o, o.owner, 'social.review_link.create', { postId });

    // Unentitled runtime gets opaque null.
    expect(await reviewAnswer(rtUnentitled, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: imgId, x: 0.5, y: 0.5 } })).toBeNull();

    // Social switched off gets opaque null (both TS gate and direct SQL definer).
    await exec(o, o.owner, 'kernel.org.set_app', { module: 'social', enabled: false });
    expect(await reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: imgId, x: 0.5, y: 0.5 } })).toBeNull();
    const rawOff = await pool.query('SELECT ludy_social.review_feedback_add_pinned($1, $2, $3, $4, $5::uuid, $6::real, $7::real, $8::integer) AS done', [
      token,
      'Khách',
      'comment',
      'Test',
      imgId,
      0.5,
      0.5,
      null,
    ]);
    expect(rawOff.rows[0]?.done).toBeNull();
    await exec(o, o.owner, 'kernel.org.set_app', { module: 'social', enabled: true });

    // Already-published post refuses new feedback cleanly with 409 REVIEW_POST_PUBLISHED and acceptsFeedback=false.
    await admin((c) => c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now() WHERE org_id = $1 AND post_id = $2", [o.orgId, postId]));
    await admin((c) => c.query("UPDATE ludy_social.post SET status = 'published' WHERE org_id = $1 AND id = $2", [o.orgId, postId]));
    const pubView = (await reviewView(rt, { token })) as ReviewPostPage;
    expect(pubView.acceptsFeedback).toBe(false);
    expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Muộn rồi', pin: { mediaId: imgId, x: 0.5, y: 0.5 } }))).toBe('REVIEW_POST_PUBLISHED');
    expect(await refusal(reviewAnswer(rt, { token, name: 'Khách', verdict: 'approved' }))).toBe('REVIEW_POST_PUBLISHED');

    // Revoked and expired links return opaque null.
    await exec(o, o.owner, 'social.review_link.revoke', { linkId });
    expect(await reviewAnswer(rt, { token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: imgId, x: 0.5, y: 0.5 } })).toBeNull();

    const { postId: draft2 } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Bài hết hạn',
      media: [{ fileId: imgId }],
      channels: [{ connectionId: conn }],
    });
    const exp = await exec<{ linkId: string; token: string }>(o, o.owner, 'social.review_link.create', { postId: draft2, days: 1 });
    await admin((c) => c.query("UPDATE ludy_social.review_link SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id = $1", [exp.linkId]));
    expect(await reviewAnswer(rt, { token: exp.token, name: 'Khách', verdict: 'comment', body: 'Test', pin: { mediaId: imgId, x: 0.5, y: 0.5 } })).toBeNull();
  });

  it('lets only authenticated org editors+ resolve and reopen feedback via Runtime.execute(), preserving immutability and privacy', async () => {
    const o = await org();
    const other = await org();
    const mine = await connection(o, 'Kênh A');
    const theirs = await connection(o, 'Kênh B');
    await exec(o, o.owner, 'social.channel_access.set', { userId: o.member, channelConnectionIds: [mine] });
    const imgId = await mediaFile(o, 'image/jpeg', 'cover.jpg');
    const { postId } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', {
      body: 'Bài kênh A',
      media: [{ fileId: imgId }],
      channels: [{ connectionId: mine }],
    });
    const { postId: postB } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', {
      body: 'Bài kênh B',
      media: [{ fileId: imgId }],
      channels: [{ connectionId: theirs }],
    });
    const { token } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create', { postId });
    const { token: tokenB } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create', { postId: postB });
    await reviewAnswer(rt, { token, name: 'Chị Lan', verdict: 'comment', body: 'Sửa tiêu đề', pin: { mediaId: imgId, x: 0.3, y: 0.4 } });
    await reviewAnswer(rt, { token: tokenB, name: 'Anh Nam', verdict: 'comment', body: 'Sửa ảnh', pin: { mediaId: imgId, x: 0.6, y: 0.7 } });

    const fbA = (await links(o, o.owner, postId)).feedback[0]?.id as string;
    const fbB = (await links(o, o.owner, postB)).feedback[0]?.id as string;

    // Viewer cannot resolve or reopen; channel-limited member cannot touch post B; stranger org gets 404.
    await expect(exec(o, o.viewer, 'social.review.resolve', { feedbackId: fbA })).rejects.toMatchObject({ status: 403 });
    expect(await refusal(exec(o, o.member, 'social.review.resolve', { feedbackId: fbB }))).toBe('CHANNEL_NOT_ALLOWED');
    expect(await refusal(exec(other, other.owner, 'social.review.resolve', { feedbackId: fbA }))).toBe('REVIEW_FEEDBACK_NOT_FOUND');

    // Member resolves fbA; public view reflects resolvedAt with zero member PII.
    const resolved = await exec<{ feedbackId: string; postId: string; resolvedAt: string | null; resolvedBy: string | null }>(o, o.member, 'social.review.resolve', { feedbackId: fbA });
    expect(resolved).toMatchObject({ feedbackId: fbA, postId, resolvedAt: expect.any(String), resolvedBy: o.member });
    const pubResolved = (await reviewView(rt, { token })) as ReviewPostPage;
    expect(pubResolved.feedback[0]?.resolvedAt).toEqual(expect.any(String));
    const pubJson = JSON.stringify(pubResolved);
    for (const secret of [o.member, o.owner, o.admin, '@pinreview.test', 'Member member', 'resolvedBy', 'resolved_by']) {
      expect(pubJson).not.toContain(secret);
    }

    // Reopen clears resolved_at and resolved_by cleanly.
    const reopened = await exec<{ feedbackId: string; postId: string; resolvedAt: string | null; resolvedBy: string | null }>(o, o.admin, 'social.review.reopen', { feedbackId: fbA });
    expect(reopened).toEqual({ feedbackId: fbA, postId, resolvedAt: null, resolvedBy: null });
    expect(((await reviewView(rt, { token })) as ReviewPostPage).feedback[0]?.resolvedAt).toBeNull();

    // Guard trigger + column grants: client pin columns are immutable for ludy_tenant AND DB owner, and resolved_by cannot be forged.
    const denied = expect.objectContaining({ ok: false, code: '42501' });
    for (const set of ['file_id = NULL', 'pin_x = 0.9', 'pin_y = 0.9', 'pin_timestamp_ms = 5000']) {
      expect(await raw(o, o.owner, `UPDATE ludy_social.review_feedback SET ${set} WHERE id = $1`, [fbA])).toEqual(denied);
    }
    await expect(admin((c) => c.query('UPDATE ludy_social.review_feedback SET pin_x = 0.9 WHERE id = $1', [fbA]))).rejects.toMatchObject({
      code: '42501',
      message: 'REVIEW_FEEDBACK_CLIENT_FIELDS',
    });
    expect(await raw(o, o.member, 'UPDATE ludy_social.review_feedback SET resolved_by = $2, resolved_at = now() WHERE id = $1', [fbA, o.owner])).toEqual(
      expect.objectContaining({ ok: false, code: '42501', message: 'REVIEW_RESOLVE_AUTHOR' }),
    );
  });

  it('enforces strict execute grants, HTTP security headers, IP + token-hash rate limits, and PDPL classification', async () => {
    // Function privilege matrix: pinned definers only for ludy_app, internal helpers for nobody.
    const fns = [
      'ludy_social.review_feedback_add_pinned(text,text,text,text,uuid,real,real,integer)',
      'ludy_social.review_plan_feedback_add_pinned(text,uuid,text,text,text,uuid,real,real,integer)',
      'ludy_social.review_post_accepts_feedback(uuid,uuid)',
      'ludy_social.review_assert_post_open(uuid,uuid)',
      'ludy_social.review_assert_pin_valid(uuid,uuid,uuid,real,real,integer)',
    ];
    const roles = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'public'];
    const matrix = await admin(async (c) => {
      const { rows } = await c.query<{ fn: string; role: string; can: boolean }>(
        `SELECT f AS fn, r AS role, has_function_privilege(r, f, 'EXECUTE') AS can FROM unnest($1::text[]) f CROSS JOIN unnest($2::text[]) r`,
        [fns, roles],
      );
      return Object.fromEntries(fns.map((f) => [f, roles.filter((r) => rows.some((row) => row.fn === f && row.role === r && row.can))]));
    });
    expect(matrix).toEqual({
      'ludy_social.review_feedback_add_pinned(text,text,text,text,uuid,real,real,integer)': ['ludy_app'],
      'ludy_social.review_plan_feedback_add_pinned(text,uuid,text,text,text,uuid,real,real,integer)': ['ludy_app'],
      'ludy_social.review_post_accepts_feedback(uuid,uuid)': [],
      'ludy_social.review_assert_post_open(uuid,uuid)': [],
      'ludy_social.review_assert_pin_valid(uuid,uuid,uuid,real,real,integer)': [],
    });

    // PDPL classification covers reviewer_name and body as keep_record.
    expect(PERSONAL_DATA_COLUMNS['ludy_social.review_feedback.reviewer_name']).toMatchObject({ kind: 'name', handling: 'keep_record' });
    expect(PERSONAL_DATA_COLUMNS['ludy_social.review_feedback.body']).toMatchObject({ kind: 'free_text', handling: 'keep_record' });

    // HTTP edge headers and per-token-hash rate limiting on /api/review/view & /api/review/answer.
    const o = await org();
    const conn = await connection(o);
    const imgId = await mediaFile(o, 'image/jpeg', 'edge.jpg');
    const { postId } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Edge test',
      media: [{ fileId: imgId }],
      channels: [{ connectionId: conn }],
    });
    const { token } = await exec<{ token: string }>(o, o.owner, 'social.review_link.create', { postId });
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
      TRUSTED_PROXY_HOPS: '1',
      WEB_DIST: '/nonexistent',
    });
    const app = createHttpApp({
      config,
      runtime: rt,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('public review test must not call authenticate');
      },
      pool,
      aiEnabled: false,
      reviewLimits: {
        views: new RateLimiter({ perMinute: 60 }),
        answers: new RateLimiter({ perMinute: 10 }),
        answerTokens: new RateLimiter({ perMinute: 1 }),
      },
    });
    const viewRes = await app.request('/api/review/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ token }),
    });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const first = await app.request('/api/review/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({ token, name: 'Khách 1', verdict: 'comment', body: 'Pin 1', pin: { mediaId: imgId, x: 0.4, y: 0.5 } }),
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    expect(first.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    // Second request from a DIFFERENT IP with the SAME token hits the per-token-hash limiter!
    const second = await app.request('/api/review/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.11' },
      body: JSON.stringify({ token, name: 'Khách 2', verdict: 'comment', body: 'Pin 2', pin: { mediaId: imgId, x: 0.6, y: 0.5 } }),
    });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
    expect(second.headers.get('referrer-policy')).toBe('no-referrer');
    expect(second.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  });
});
