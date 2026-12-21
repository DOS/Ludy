// Four-eyes approval (#740) on PostgreSQL 17: owners turn it on per channel; then the author of a post may not approve
// it there (asking for changes and rejecting stay allowed), someone else must; off, nothing changes. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social channel sets on PostgreSQL (#774)', () => {
  const dbName = `ludy_test_social_sets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  type Set = { id: string; name: string; connectionIds: string[] };
  const sets = (o: Org, user: string) => rt.query<Set[]>('social.channel_set.list', {}, { actor: asUser(user), orgId: o.orgId });
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e as { code?: string }).code ?? String(e));

  it('lets owners and admins save and remove sets that everyone reads', async () => {
    const o = await org();
    const a = await connection(o.orgId, o.owner);
    const b = await connection(o.orgId, o.owner);
    const { setId } = await exec<{ setId: string }>(o, o.admin, 'social.channel_set.save', { name: 'Thương hiệu  A', connectionIds: [a, b, a] });
    expect(await sets(o, o.viewer)).toEqual([expect.objectContaining({ id: setId, name: 'Thương hiệu A', connectionIds: [a, b] })]);
    expect(await code(exec(o, o.member, 'social.channel_set.save', { name: 'B', connectionIds: [a] }))).toBe('FORBIDDEN');
    // Names are unique whatever their case; renaming a set to its own name is fine.
    expect(await code(exec(o, o.owner, 'social.channel_set.save', { name: 'thương hiệu a', connectionIds: [a] }))).toBe('CHANNEL_SET_NAME_TAKEN');
    await exec(o, o.owner, 'social.channel_set.save', { setId, name: 'Thương hiệu A', connectionIds: [b] });
    expect((await sets(o, o.member))[0]?.connectionIds).toEqual([b]);
    // A channel of another org, or a made-up one, is refused.
    const other = await org();
    const foreign = await connection(other.orgId, other.owner);
    expect(await code(exec(o, o.owner, 'social.channel_set.save', { name: 'Lạ', connectionIds: [foreign] }))).toBe('CHANNEL_NOT_FOUND');
    expect(await sets(other, other.owner)).toEqual([]);
    expect(await exec(o, o.owner, 'social.channel_set.remove', { setId })).toMatchObject({ removed: true });
    expect(await sets(o, o.owner)).toEqual([]);
  });

  it('leaves out a channel disconnected after the set was saved', async () => {
    const o = await org();
    const a = await connection(o.orgId, o.owner);
    const b = await connection(o.orgId, o.owner);
    await exec(o, o.owner, 'social.channel_set.save', { name: 'Cả hai', connectionIds: [a, b] });
    await admin((c) => c.query("UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE id = $1", [b]));
    expect((await sets(o, o.owner))[0]?.connectionIds).toEqual([a]);
  });

  // A shared posting queue on a set (#9256).
  type Queue = { slots: { weekday: number; minute: number }[]; timeZone: string | null; nextFree: string[]; followsSet?: { id: string; name: string } | null };
  type PostView = { variants: { id: string; connectionId: string; revision: number; contentHash: string; queueSlotAt: string | null }[] };
  const queueOf = (o: Org, user: string, connectionId: string) => rt.query<Queue>('social.queue.get', { connectionId }, { actor: asUser(user), orgId: o.orgId });
  const getPost = (o: Org, postId: string) => rt.query<PostView>('social.post.get', { postId }, { actor: asUser(o.viewer), orgId: o.orgId });
  const shared = { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 1, minute: 540 }, { weekday: 3, minute: 1200 }] };
  const plain = (q: Queue) => q.slots.map((s) => ({ weekday: s.weekday, minute: s.minute }));

  it('writes a set queue into members without slots and leaves channels with their own', async () => {
    const o = await org();
    const a = await connection(o.orgId, o.owner);
    const b = await connection(o.orgId, o.owner);
    const own = await connection(o.orgId, o.owner);
    await exec(o, o.owner, 'social.queue.set', { connectionId: own, timeZone: 'Asia/Bangkok', slots: [{ weekday: 5, minute: 600 }] });
    const { setId } = await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Thương hiệu A', connectionIds: [a, b, own] });
    expect(await code(exec(o, o.member, 'social.channel_set.set_queue', { setId, queue: shared }))).toBe('FORBIDDEN');
    const out = await exec<{ following: string[]; own: string[] }>(o, o.admin, 'social.channel_set.set_queue', { setId, queue: shared });
    expect(new Set(out.following)).toEqual(new Set([a, b]));
    expect(out.own).toEqual([own]);
    for (const id of [a, b]) {
      const q = await queueOf(o, o.viewer, id);
      expect(plain(q)).toEqual(shared.slots);
      expect(q.timeZone).toBe('Asia/Ho_Chi_Minh');
      expect(q.followsSet).toEqual({ id: setId, name: 'Thương hiệu A' });
      // "Thêm vào hàng đợi" picks from these slots: the next free ones come from the set's schedule.
      expect(q.nextFree.length).toBeGreaterThan(0);
    }
    const kept = await queueOf(o, o.owner, own);
    expect(plain(kept)).toEqual([{ weekday: 5, minute: 600 }]);
    expect(kept.followsSet).toBeNull();
    // Scheduling a post with "Thêm vào hàng đợi" places the inheriting channel on the set's next free slot and the
    // overridden channel on its own next free slot.
    const nextA = (await queueOf(o, o.viewer, a)).nextFree[0];
    const nextOwn = kept.nextFree[0];
    const { postId } = await exec<{ postId: string }>(o, o.member, 'social.post.create', {
      body: 'Bài đăng dùng hàng đợi nhóm',
      channels: [{ connectionId: a }, { connectionId: own }],
    });
    await exec(o, o.member, 'social.post.submit', { postId });
    const created = await getPost(o, postId);
    await exec(o, o.owner, 'social.variant.decide', {
      postId,
      decision: 'approved',
      variants: created.variants.map((v) => ({ variantId: v.id, revision: v.revision, contentHash: v.contentHash })),
    });
    await exec(o, o.owner, 'social.variant.schedule', { postId, queue: true });
    const scheduled = await getPost(o, postId);
    expect(scheduled.variants.find((v) => v.connectionId === a)?.queueSlotAt).toBe(nextA);
    expect(scheduled.variants.find((v) => v.connectionId === own)?.queueSlotAt).toBe(nextOwn);
    const listed = (await sets(o, o.member))[0] as Set & { queue: unknown; following: string[] };
    expect(listed.queue).toEqual(shared);
    expect(new Set(listed.following)).toEqual(new Set([a, b]));

    // A new schedule reaches the followers only.
    const next = { timeZone: 'Asia/Ho_Chi_Minh', slots: [{ weekday: 2, minute: 480 }] };
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: next });
    expect(plain(await queueOf(o, o.owner, a))).toEqual(next.slots);
    expect(plain(await queueOf(o, o.owner, own))).toEqual([{ weekday: 5, minute: 600 }]);
  });

  it('turns a follow into own slots on a slot edit, keeps it on a pause, and switches back in one click', async () => {
    const o = await org();
    const a = await connection(o.orgId, o.owner);
    const { setId } = await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Nhóm', connectionIds: [a] });
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: shared });
    // Pausing sends the same slots: still following.
    await exec(o, o.owner, 'social.queue.set', { connectionId: a, timeZone: shared.timeZone, slots: shared.slots, paused: true });
    expect((await queueOf(o, o.owner, a)).followsSet?.id).toBe(setId);
    // Changing the slots makes them the channel's own.
    await exec(o, o.owner, 'social.queue.set', { connectionId: a, timeZone: shared.timeZone, slots: [{ weekday: 7, minute: 60 }] });
    expect((await queueOf(o, o.owner, a)).followsSet).toBeNull();
    // A later group change leaves it alone.
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: { ...shared, slots: [{ weekday: 4, minute: 0 }] } });
    expect(plain(await queueOf(o, o.owner, a))).toEqual([{ weekday: 7, minute: 60 }]);
    // "Dùng lịch theo nhóm".
    expect(await code(exec(o, o.member, 'social.queue.follow_set', { connectionId: a, setId }))).toBe('FORBIDDEN');
    await exec(o, o.owner, 'social.queue.follow_set', { connectionId: a, setId });
    const back = await queueOf(o, o.owner, a);
    expect(plain(back)).toEqual([{ weekday: 4, minute: 0 }]);
    expect(back.followsSet?.id).toBe(setId);
    // "Dùng lịch riêng": the same slots, now its own, and a group change leaves them.
    await exec(o, o.owner, 'social.queue.follow_set', { connectionId: a, setId: null });
    expect((await queueOf(o, o.owner, a)).followsSet).toBeNull();
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: { ...shared, slots: [{ weekday: 5, minute: 0 }] } });
    expect(plain(await queueOf(o, o.owner, a))).toEqual([{ weekday: 4, minute: 0 }]);
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: { ...shared, slots: [{ weekday: 4, minute: 0 }] } });
    await exec(o, o.owner, 'social.queue.follow_set', { connectionId: a, setId });
    // A shared queue holds at least one slot; clearing is queue null.
    expect(await code(exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: { ...shared, slots: [] } }))).toBe('VALIDATION');
    // Clearing the set's schedule leaves the slots as the channel's own.
    expect(await exec(o, o.owner, 'social.channel_set.set_queue', { setId, queue: null })).toMatchObject({ following: [], own: [a] });
    const after = await queueOf(o, o.owner, a);
    expect(plain(after)).toEqual([{ weekday: 4, minute: 0 }]);
    expect(after.followsSet).toBeNull();
    expect(await code(exec(o, o.owner, 'social.queue.follow_set', { connectionId: a, setId }))).toBe('CHANNEL_SET_NO_QUEUE');
  });

  it('follows one set at a time, releases channels taken out of a set, and keeps sets per org', async () => {
    const o = await org();
    const a = await connection(o.orgId, o.owner);
    const b = await connection(o.orgId, o.owner);
    const first = (await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Một', connectionIds: [a, b] })).setId;
    const second = (await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Hai', connectionIds: [a] })).setId;
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId: first, queue: shared });
    const out = await exec<{ following: string[]; own: string[] }>(o, o.owner, 'social.channel_set.set_queue', { setId: second, queue: { timeZone: 'UTC', slots: [{ weekday: 6, minute: 30 }] } });
    // a follows the first set already, which still holds it.
    expect(out).toMatchObject({ following: [], own: [a] });
    expect((await queueOf(o, o.owner, a)).followsSet?.id).toBe(first);
    expect(await code(exec(o, o.owner, 'social.queue.follow_set', { connectionId: b, setId: second }))).toBe('CHANNEL_NOT_IN_SET');
    // Taking b out of the first set releases it with the slots it had.
    await exec(o, o.owner, 'social.channel_set.save', { setId: first, name: 'Một', connectionIds: [a] });
    const freed = await queueOf(o, o.owner, b);
    expect(freed.followsSet).toBeNull();
    expect(plain(freed)).toEqual(shared.slots);
    // Removing the first set: a keeps its slots as its own and the second set may take it.
    await exec(o, o.owner, 'social.channel_set.remove', { setId: first });
    expect((await queueOf(o, o.owner, a)).followsSet).toBeNull();
    await exec(o, o.owner, 'social.queue.follow_set', { connectionId: a, setId: second });
    expect(plain(await queueOf(o, o.owner, a))).toEqual([{ weekday: 6, minute: 30 }]);
    // Another org cannot reach the set.
    const other = await org();
    expect(await code(exec(other, other.owner, 'social.channel_set.set_queue', { setId: second, queue: shared }))).toBe('CHANNEL_SET_NOT_FOUND');
  });

  it('locks removed and added members in id order without deadlock when saving sets concurrently', async () => {
    const o = await org();
    const raw = [await connection(o.orgId, o.owner), await connection(o.orgId, o.owner)].sort();
    const low = raw[0] as string;
    const high = raw[1] as string;
    const setS = (await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Bộ S', connectionIds: [high] })).setId;
    const setT = (await exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { name: 'Bộ T', connectionIds: [low, high] })).setId;
    await exec(o, o.owner, 'social.channel_set.set_queue', { setId: setS, queue: shared });
    // Concurrently: S removes high and adds low while T configures [low, high], so both lock [low, high] in id order.
    const [savedS, queuedT] = await Promise.all([
      exec<{ setId: string }>(o, o.owner, 'social.channel_set.save', { setId: setS, name: 'Bộ S', connectionIds: [low] }),
      exec<{ following: string[]; own: string[] }>(o, o.owner, 'social.channel_set.set_queue', {
        setId: setT,
        queue: { timeZone: 'UTC', slots: [{ weekday: 2, minute: 600 }] },
      }),
    ]);
    expect(savedS.setId).toBe(setS);
    expect([...queuedT.following, ...queuedT.own].sort()).toEqual([low, high]);
    expect((await queueOf(o, o.owner, high)).followsSet).not.toEqual({ id: setS, name: 'Bộ S' });
  });
});
