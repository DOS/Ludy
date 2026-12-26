// An org's link-in-bio page on PostgreSQL 17 (#707): owners and admins save one page; the public definers show a
// published page of an active org and nothing else (no button link, no file key), follow its buttons and posts while
// counting people only, and hand out only the files the page shows. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each
// run makes its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, type BioPage } from '@ludy/mod-social';
import { bioGo, bioImage, bioView, renderBioPage } from '../src/bio-page.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { ConcurrencySemaphore } from '../src/public-edge.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social link-in-bio page on PostgreSQL (#707)', () => {
  const dbName = `ludy_test_social_bio_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@social.test`, name: null });
  }

  type Org = { orgId: string; owner: string; admin: string; member: string; other: string; viewer: string; };
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const roles = { admin: await person('admin'), member: await person('member'), other: await person('other'), viewer: await person('viewer') };
    const role = { admin: 'admin', member: 'member', other: 'member', viewer: 'viewer' } as const;
    for (const [key, id] of Object.entries(roles)) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role[key as keyof typeof role]]));
    }
    return { orgId, owner, ...roles };
  }

  async function connection(orgId: string, owner: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [orgId, id, 'sandbox', `acct-${id.slice(0, 8)}`, 'Kênh thử', owner],
      ),
    );
    return id;
  }

  const exec = <O>(o: Org, user: string, name: string, input: unknown) => rt.execute<O>(name, input, { actor: asUser(user), orgId: o.orgId });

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
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function socialFile(orgId: string, owner: string, type = 'image/jpeg', sizeBytes = 1000, bytes?: Uint8Array) {
    const id = randomUUID();
    const sha = bytes ? createHash('sha256').update(bytes).digest('hex') : createHash('sha256').update(id).digest('hex');
    const finalSize = bytes ? bytes.byteLength : sizeBytes;
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by) VALUES ($1, $2, $3, $4, $5, 'anh.jpg', $6, $7, 'social', $8)",
        [orgId, id, sha, `org/${orgId}/${sha}`, `content:${sha}`, type, finalSize, owner],
      ),
    );
    return { id, key: `org/${orgId}/${sha}`, sha };
  }
  const save = (o: Org, user: string, input: Record<string, unknown>) => exec<{ pageId: string; slug: string }>(o, user, 'social.bio.save', input);
  const page = (o: Org, user: string) => rt.query<BioPage | null>('social.bio.get', {}, { actor: asUser(user), orgId: o.orgId });
  // As the API login role, the one the public routes use.
  const fileOf = async (slug: string, fileId: string) => (await pool.query<{ storage_key: string }>('SELECT storage_key FROM ludy_social.bio_page_file($1, $2::uuid)', [slug, fileId])).rows;

  it('saves one page per org, shows it only when published, and nothing of it but what it shows', async () => {
    const o = await org();
    const avatar = (await socialFile(o.orgId, o.owner)).id;
    const input = { slug: 'tiem-banh', title: 'Tiệm Bánh <B>', about: 'Bánh mỗi ngày', avatarFileId: avatar, buttons: [{ label: 'Đặt bánh', url: 'https://tiembanh.example/dat' }, { label: 'Zalo', url: 'https://zalo.me/0900000000' }], showPosts: true, published: false };
    await expect(save(o, o.member, input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await save(o, o.admin, input);
    expect(await bioView(rt, 'tiem-banh')).toBeNull();
    await save(o, o.owner, { ...input, published: true });
    const view = await bioView(rt, 'tiem-banh');
    expect(view).toEqual({ title: 'Tiệm Bánh <B>', about: 'Bánh mỗi ngày', avatar: true, avatarId: avatar, buttons: [{ label: 'Đặt bánh' }, { label: 'Zalo' }], posts: [], inquiryEnabled: false, webChatWidgetKey: null });
    expect(JSON.stringify(view)).not.toContain('tiembanh.example');
    const html = renderBioPage('tiem-banh', view as NonNullable<typeof view>);
    expect(html).toContain('Tiệm Bánh &lt;B&gt;');
    expect(html).toContain('href="/b/tiem-banh/go/button:0"');
    expect(html).not.toContain('<script');

    // Another org cannot take the slug; a reserved word is refused.
    const b = await org();
    await expect(save(b, b.owner, { ...input, avatarFileId: null })).rejects.toMatchObject({ code: 'BIO_SLUG_TAKEN' });
    await expect(save(b, b.owner, { ...input, avatarFileId: null, slug: 'api' })).rejects.toThrow();
    // Another org's file is not an avatar.
    await expect(save(b, b.owner, { ...input, slug: 'cua-hang-b', avatarFileId: avatar })).rejects.toMatchObject({ code: 'MEDIA_NOT_FOUND' });
  });

  it('follows buttons and shown posts, counting people only, and hands out only the files it shows', async () => {
    const o = await org();
    const conn = await connection(o.orgId, o.owner);
    const avatar = (await socialFile(o.orgId, o.owner)).id;
    const other = (await socialFile(o.orgId, o.owner)).id;
    const image = (await socialFile(o.orgId, o.owner)).id;
    const { postId } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', { body: 'Bánh mới', linkUrl: 'https://tiembanh.example/moi', media: [{ fileId: image }], channels: [{ connectionId: conn }] });
    await admin((c) => c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now(), external_url = 'https://social.example/p/1' WHERE post_id = $1", [postId]));
    await save(o, o.owner, { slug: 'bio-tiem', title: 'Tiệm', avatarFileId: avatar, buttons: [{ label: 'Website', url: 'https://tiembanh.example/' }], showPosts: true, published: true });
    const view = await bioView(rt, 'bio-tiem');
    expect(view?.posts).toEqual([{ postId, fileId: image, excerpt: 'Bánh mới', linked: true }]);

    expect(await bioGo(rt, 'bio-tiem', 'button:0', 'Mozilla/5.0')).toBe('https://tiembanh.example/');
    expect(await bioGo(rt, 'bio-tiem', 'button:0', 'facebookexternalhit/1.1')).toBe('https://tiembanh.example/');
    // Zalo's in-app browser is a person; WhatsApp's link preview fetcher is not.
    expect(await bioGo(rt, 'bio-tiem', 'button:0', 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36 Zalo android/12345 ZaloTheme/light')).toBe('https://tiembanh.example/');
    expect(await bioGo(rt, 'bio-tiem', 'button:0', 'WhatsApp/2.23.20.0 A')).toBe('https://tiembanh.example/');
    expect(await bioGo(rt, 'bio-tiem', `post:${postId}`, 'Mozilla/5.0')).toBe('https://tiembanh.example/moi');
    expect(await bioGo(rt, 'bio-tiem', 'button:5', 'Mozilla/5.0')).toBeNull();
    expect(await bioGo(rt, 'bio-tiem', `post:${randomUUID()}`, 'Mozilla/5.0')).toBeNull();
    expect(await bioGo(rt, 'khong-co', 'button:0', 'Mozilla/5.0')).toBeNull();
    expect((await page(o, o.viewer))?.clicks).toEqual({ 'button:0': 2, [`post:${postId}`]: 1 });

    // Files: the avatar and the shown post's image, nothing else of the org; none once the page is hidden.
    expect((await fileOf('bio-tiem', avatar)).length).toBe(1);
    expect((await fileOf('bio-tiem', image)).length).toBe(1);
    expect(await fileOf('bio-tiem', other)).toEqual([]);
    await save(o, o.owner, { slug: 'bio-tiem', title: 'Tiệm', avatarFileId: avatar, buttons: [], showPosts: false, published: true });
    expect(await fileOf('bio-tiem', image)).toEqual([]);
    expect(await bioGo(rt, 'bio-tiem', `post:${postId}`, 'Mozilla/5.0')).toBeNull();
    await save(o, o.owner, { slug: 'bio-tiem', title: 'Tiệm', avatarFileId: avatar, buttons: [], showPosts: false, published: false });
    expect(await fileOf('bio-tiem', avatar)).toEqual([]);
    // The API role cannot write clicks; only the definer does.
    await expect(pool.query("INSERT INTO ludy_social.bio_click (org_id, page_id, target, day) SELECT org_id, id, 'button:0', current_date FROM ludy_social.bio_page")).rejects.toMatchObject({ code: '42501' });
  });

  it('answers as an unknown page while Social is off for the org, and as before once it is on (ADR-0053, C2)', async () => {
    const o = await org();
    const conn = await connection(o.orgId, o.owner);
    const image = (await socialFile(o.orgId, o.owner)).id;
    const { postId } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', { body: 'Bánh mới', linkUrl: 'https://tiembanh.example/moi', media: [{ fileId: image }], channels: [{ connectionId: conn }] });
    await admin((c) => c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now(), external_url = 'https://social.example/p/1' WHERE post_id = $1", [postId]));
    const avatar = (await socialFile(o.orgId, o.owner)).id;
    await save(o, o.owner, { slug: 'bio-tat', title: 'Tiệm', avatarFileId: avatar, buttons: [{ label: 'Website', url: 'https://tiembanh.example/' }], showPosts: true, published: true });
    const setApp = (enabled: boolean) => rt.execute('kernel.org.set_app', { module: 'social', enabled }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(await bioView(rt, 'bio-tat')).not.toBeNull();
    await setApp(false);
    // The same answers as for a slug that never existed, and no click is counted.
    expect(await bioView(rt, 'bio-tat')).toEqual(await bioView(rt, 'khong-co-trang-nay'));
    expect(await bioGo(rt, 'bio-tat', 'button:0', 'Mozilla/5.0')).toBeNull();
    expect(await fileOf('bio-tat', avatar)).toEqual([]);
    await setApp(true);
    expect(await bioView(rt, 'bio-tat')).not.toBeNull();
    expect(await bioGo(rt, 'bio-tat', 'button:0', 'Mozilla/5.0')).toBe('https://tiembanh.example/');
    expect((await fileOf('bio-tat', avatar)).length).toBe(1);
    expect((await page(o, o.viewer))?.clicks).toEqual({ 'button:0': 1 });
  });

  it('serves stored grid thumbnails (?size=thumb), bounds concurrent image reads with a semaphore, and renders WCAG 1.4.11 field borders (#8199)', async () => {
    const o = await org();
    const conn = await connection(o.orgId, o.owner);
    const origBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 10]);
    const original = await socialFile(o.orgId, o.owner, 'image/jpeg', origBytes.byteLength, origBytes);
    const thumb = await socialFile(o.orgId, o.owner, 'image/jpeg', thumbBytes.byteLength, thumbBytes);
    const oversizedThumb = await socialFile(o.orgId, o.owner, 'image/jpeg', 600 * 1024);

    // Rejects thumbnails over 512 KiB.
    await expect(
      exec(o, o.owner, 'social.post.create', {
        body: 'Ảnh quá lớn',
        media: [{ fileId: original.id, thumbFileId: oversizedThumb.id }],
        channels: [{ connectionId: conn }],
      }),
    ).rejects.toMatchObject({ code: 'THUMBNAIL_TOO_LARGE', status: 422 });

    const { postId } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', {
      body: 'Bánh mới có thumbnail',
      linkUrl: 'https://tiembanh.example/thumb',
      media: [{ fileId: original.id, thumbFileId: thumb.id }],
      channels: [{ connectionId: conn }],
    });
    const smallFallbackBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7]);
    const fallbackImg = await socialFile(o.orgId, o.owner, 'image/jpeg', smallFallbackBytes.byteLength, smallFallbackBytes);
    const { postId: fallbackPostId } = await exec<{ postId: string }>(o, o.owner, 'social.post.create', {
      body: 'Bánh nhỏ không có thumbnail riêng',
      linkUrl: 'https://tiembanh.example/fallback',
      media: [{ fileId: fallbackImg.id }],
      channels: [{ connectionId: conn }],
    });
    await admin((c) =>
      c.query("UPDATE ludy_social.post_variant SET status = 'published', published_at = now(), external_url = 'https://social.example/p/thumb' WHERE post_id = ANY($1::uuid[])", [
        [postId, fallbackPostId],
      ]),
    );
    await save(o, o.owner, { slug: 'bio-thumb', title: 'Tiệm Ảnh', buttons: [], showPosts: true, published: true, inquiryEnabled: true });

    // Rendered bio page uses ?size=thumb in the post grid and WCAG 1.4.11 --field-border token.
    const view = await bioView(rt, 'bio-thumb');
    const html = renderBioPage('bio-thumb', view!);
    expect(html).toContain(`/b/bio-thumb/img/${original.id}?size=thumb`);
    expect(html).toContain('--field-border: #71717a');
    expect(html).toContain('border: 1px solid var(--field-border)');

    // Stored thumbnail is returned for size='thumb'; original is returned for size='full';
    // small original without thumbFileId reports variant='full' (never falsely labeled 'thumb').
    const blobs = new Map<string, Uint8Array>([
      [original.key, origBytes],
      [thumb.key, thumbBytes],
      [fallbackImg.key, smallFallbackBytes],
    ]);
    let inFlight = 0;
    let peakInFlight = 0;
    const blockers: Array<() => void> = [];
    let holdReads = false;
    const store = {
      async get(key: string) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          if (holdReads) {
            await new Promise<void>((resolve) => {
              blockers.push(resolve);
            });
          }
          const b = blobs.get(key);
          if (!b) throw new Error(`missing ${key}`);
          return b;
        } finally {
          inFlight -= 1;
        }
      },
    } as unknown as BlobStore;

    const thumbRes = await bioImage(rt, store, 'bio-thumb', original.id, { size: 'thumb' });
    expect(thumbRes?.variant).toBe('thumb');
    expect(Buffer.from(thumbRes!.bytes)).toEqual(Buffer.from(thumbBytes));

    const fullRes = await bioImage(rt, store, 'bio-thumb', original.id, { size: 'full' });
    expect(fullRes?.variant).toBe('full');
    expect(Buffer.from(fullRes!.bytes)).toEqual(Buffer.from(origBytes));

    const fallbackRes = await bioImage(rt, store, 'bio-thumb', fallbackImg.id, { size: 'thumb' });
    expect(fallbackRes?.variant).toBe('full');
    expect(Buffer.from(fallbackRes!.bytes)).toEqual(Buffer.from(smallFallbackBytes));

    // HTTP route enforces bounded concurrent reads via ConcurrencySemaphore (max 2 -> 3rd gets 503 + Retry-After).
    const sem = new ConcurrencySemaphore({ maxConcurrent: 2, maxQueue: 0, retryAfterSeconds: 2 });
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      AUTH_UPSTREAM_URL: 'http://127.0.0.1:9',
    });
    const app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate: async () => {
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthenticated');
      },
      pool,
      aiEnabled: false,
      bioImageSemaphore: sem,
    });

    holdReads = true;
    const r1 = app.request(`/b/bio-thumb/img/${original.id}?size=thumb`);
    const r2 = app.request(`/b/bio-thumb/img/${original.id}?size=thumb`);
    // Wait until both reads are inside store.get().
    while (blockers.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const r3 = await app.request(`/b/bio-thumb/img/${original.id}?size=thumb`);
    expect(r3.status).toBe(503);
    expect(r3.headers.get('retry-after')).toBe('2');
    expect(peakInFlight).toBeLessThanOrEqual(2);

    holdReads = false;
    for (const release of blockers) release();
    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-ludy-image-variant')).toBe('thumb');
    expect(res2.status).toBe(200);
    expect(sem.inFlight).toBe(0);
  });
});
