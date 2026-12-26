// SPDX-License-Identifier: AGPL-3.0-only
// The meeting follow-up leaves from the org's verified sender domain (#12170) on PostgreSQL 17, in its own database and orgs: the Email module's
// `email.sender.transactional_from` answers only the system, per org, and only for a domain that is verified with its DKIM record found; and the mail worker keeps
// that From only when it signs the mail (an unsigned mail from a customer domain falls back to the deployment's sender), while an `email.*` template behaves as it
// always did. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailSenderDomain, EmailTransactionalFrom } from '@ludy/kernel-contract';
import { CredentialVault, defineCommand, parseVaultKey, Runtime, type Actor } from '@ludy/kernel-runtime';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { EMAIL_DKIM_PROVIDER, configureEmail, emailCommands, emailQueries, newDomainMaterial, type NewDomainMaterial } from '@ludy/mod-email';
import { followupMailTemplate } from '../src/followup-mail.ts';
import { runMailJob, type MailTemplate, type MailTemplates } from '../src/mail-queue.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email' };
const GOOD = { txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false } as const;
const SPF_ONLY = { txtOk: true, spfOk: true, dkimOk: false, dmarcPresent: true, unavailable: false } as const;
const BAD = { txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, unavailable: false } as const;
const DEPLOYMENT_FROM = 'Ludy <noreply@ludy.test>';

interface Owner {
  userId: string;
  orgId: string;
}

// A stand-in for an `email.*` template that names the org's own domain the way the campaigns do: the From it is given is kept as it was, signed or not.
const emailStyleTemplate: MailTemplate = {
  render: async (input) => {
    const answer = await input.query!<EmailTransactionalFrom>('email.sender.transactional_from', {});
    return {
      subject: input.subject ?? 'Test',
      text: 'Xin chào',
      html: '<p>Xin chào</p>',
      ...(answer.sender ? { fromName: answer.sender.name, fromAddress: answer.sender.address, senderDomainId: answer.sender.senderDomainId, dkimSelector: answer.sender.dkimSelector } : {}),
    };
  },
};
const FOLLOWUP_PAYLOAD = {
  lang: 'vi',
  org: 'Công ty',
  batch: randomUUID(),
  greeting: 'Xin chào,',
  lead: 'Cảm ơn mọi người.',
  closing: 'Hẹn gặp lại.',
  facts: { summary: 'Chốt giá.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá', who: 'An', when: 'thứ sáu' }] },
};
// A stand-in for the sign mails: a display name only, no domain of its own, so there is no signature to wait for.
const nameOnlyTemplate: MailTemplate = { render: async (input) => ({ subject: input.subject ?? 'Test', text: 'Xin chào', html: '<p>Xin chào</p>', fromName: 'Công ty hiển thị' }) };
// A template outside email.* that sets an address and no domain id: still gated (a later template could do it).
const addressOnlyTemplate: MailTemplate = { render: async (input) => ({ subject: input.subject ?? 'Test', text: 'Xin chào', html: '<p>Xin chào</p>', fromName: 'Công ty địa chỉ', fromAddress: 'no-reply@address-only.example.com' }) };
const TEMPLATES: MailTemplates = {
  'meetings.followup': followupMailTemplate,
  'email.test_transactional': emailStyleTemplate,
  'sign.test_name_only': nameOnlyTemplate,
  'x.test_address_only': addressOnlyTemplate,
};

suite('the meeting follow-up sender domain on PostgreSQL (#12170)', () => {
  const dbName = `ludy_test_followup_from_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  const materials = new Map<string, NewDomainMaterial>();

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function newOwner(label: string): Promise<Owner> {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const userId = await upsertIdentity(createDb(pool), { issuer: 'test', subject: tag, email: `${tag}@example.com`, name: null });
    const org = await createOrg(api, asUser(userId), `Công ty ${label}`, randomUUID());
    return { userId, orgId: org.orgId };
  }
  async function add(who: Owner, domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    materials.set(`${who.orgId}:${domain}`, material);
    const sealed = vault.seal(material.privateKeyPem, { orgId: who.orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    return api.execute<EmailSenderDomain>(
      'email.sender_domain.add',
      { domain, dkimSelector: material.dkimSelector, dkimPublicKey: material.dkimPublicKey, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(who.userId), orgId: who.orgId },
    );
  }
  const record = (who: Owner, id: string, evaluation: Record<string, boolean>) => worker.execute<{ status: string }>('email.sender_domain.record_check', { id, ...evaluation }, { actor: SYSTEM, orgId: who.orgId });
  const remove = (who: Owner, id: string) => api.execute('email.sender_domain.remove', { id }, { actor: asUser(who.userId), orgId: who.orgId });
  const workerFrom = (who: Owner, actor: Actor = SYSTEM) => worker.query<EmailTransactionalFrom>('email.sender.transactional_from', {}, { actor, orgId: who.orgId });
  const sender = async (who: Owner) => (await workerFrom(who)).sender;
  const verify = async (who: Owner, domain: string, evaluation: Record<string, boolean> = GOOD) => {
    const created = await add(who, domain);
    await record(who, created.id, evaluation);
    return created.id;
  };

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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);
    // A command that queues a mail the way the follow-up does: a transactional row with a template key and its merge data.
    const queueTest = defineCommand({
      sideEffect: 'none',
      name: 'kernel.followup_from_test.queue',
      input: z.object({ template: z.string() }),
      risk: 'R1',
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async (ctx, input) =>
        createMailMessage(ctx, {
          stream: 'transactional',
          source: 'kernel.followup_from_test.queue',
          templateKey: input.template,
          to: 'nguoi-nhan@example.com',
          subject: 'Cảm ơn buổi họp',
          payload: input.template === 'meetings.followup' ? FOLLOWUP_PAYLOAD : { x: 1 },
          status: 'queued',
        }),
    });
    const registered = { commands: [...kernelCommands, ...emailCommands, queueTest], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    configureEmail({ spfInclude: null, deploymentFrom: DEPLOYMENT_FROM });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  describe('email.sender.transactional_from', () => {
    it('answers null while a domain is pending, the verified domain with its id and selector once it verifies, and always the no-reply local part', async () => {
      const a = await newOwner('pending');
      const created = await add(a, 'pending-then-ok.example.com');
      expect(await workerFrom(a)).toEqual({ sender: null });
      await record(a, created.id, GOOD);
      expect(await workerFrom(a)).toEqual({
        sender: {
          address: 'no-reply@pending-then-ok.example.com',
          name: 'Công ty pending',
          domain: 'pending-then-ok.example.com',
          senderDomainId: created.id,
          dkimSelector: materials.get(`${a.orgId}:pending-then-ok.example.com`)!.dkimSelector,
        },
      });
    });

    it('reads the org of the call alone: a domain one org holds is no sender of another, and a removed domain is no sender of anyone', async () => {
      const a = await newOwner('x1');
      const b = await newOwner('x2');
      const aDomain = await verify(a, 'shared-name.example.com');
      // b adds the same name: it waits pending while a holds it, and so is no sender for b; a stays the holder.
      const bDomain = await add(b, 'shared-name.example.com');
      await record(b, bDomain.id, GOOD);
      expect(await sender(b)).toBeNull();
      expect((await sender(a))?.senderDomainId).toBe(aDomain);
      // a lets go; b's next check verifies it, and now only b has it.
      await remove(a, aDomain);
      expect(await sender(a)).toBeNull();
      await record(b, bDomain.id, GOOD);
      expect((await sender(b))?.senderDomainId).toBe(bDomain.id);
      expect(await sender(a)).toBeNull();
    });

    it('stops answering a domain that turns failing, and answers it again once it verifies again', async () => {
      const a = await newOwner('flap');
      const id = await verify(a, 'flapping.example.com');
      expect(await sender(a)).not.toBeNull();
      await record(a, id, BAD);
      expect((await admin<{ status: string }>('SELECT status FROM ludy_email.sender_domain WHERE id = $1', [id]))[0]?.status).toBe('failing');
      expect(await sender(a)).toBeNull();
      await record(a, id, GOOD);
      expect((await sender(a))?.senderDomainId).toBe(id);
    });

    it('needs the DKIM record: a domain verified on SPF alone is no sender of a mail the worker signs', async () => {
      const a = await newOwner('spfonly');
      const id = await verify(a, 'spf-only.example.com', SPF_ONLY);
      const state = await admin<{ status: string; dkim_ok: boolean | null; spf_ok: boolean | null }>('SELECT status, dkim_ok, spf_ok FROM ludy_email.sender_domain WHERE id = $1', [id]);
      // The domain is verified (SPF or DKIM is enough for it), and still no sender here.
      expect(state[0]).toMatchObject({ status: 'verified', dkim_ok: false, spf_ok: true });
      expect(await sender(a)).toBeNull();
    });

    it('refuses every caller but the system: an owner and an MCP grant (an agent and a member Vy are refused by the unit test of the runtime rule)', async () => {
      const a = await newOwner('refuse');
      await verify(a, 'refuse.example.com');
      expect(await sender(a)).not.toBeNull();
      const callers: Array<[string, Actor]> = [
        ['an owner', asUser(a.userId)],
        ['an MCP grant', { ...asUser(a.userId), mcp: { grantId: randomUUID(), clientId: 'client', clientName: 'Test MCP', scopes: ['ludy.read'], kind: 'company' as const } }],
      ];
      for (const [who, actor] of callers) await expect(workerFrom(a, actor), who).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('takes no input at all', async () => {
      const a = await newOwner('strict');
      await expect(worker.query('email.sender.transactional_from', { localPart: 'ceo' }, { actor: SYSTEM, orgId: a.orgId })).rejects.toBeDefined();
    });
  });

  describe('the mail worker', () => {
    const queue = async (who: Owner, template: string) =>
      String((await api.execute<{ id: string }>('kernel.followup_from_test.queue', { template }, { actor: asUser(who.userId), orgId: who.orgId })).id);
    // A mailer that keeps what the send was given at the moment of the send (the worker clears the key after it).
    const mailerOf = (name: string) => {
      const seen: Array<{ fromName?: string; fromAddress?: string; signedBy: string | null }> = [];
      const mailer: MailProvider = {
        name,
        enabled: true,
        sendRetrySafety: 'never',
        send: async (mail: OutboundMail) => {
          seen.push({ ...(mail.fromName ? { fromName: mail.fromName } : {}), ...(mail.fromAddress ? { fromAddress: mail.fromAddress } : {}), signedBy: mail.dkim ? `${mail.dkim.keySelector}@${mail.dkim.domainName}` : null });
          return { status: 'accepted', providerMessageId: `em_${randomUUID()}` };
        },
      };
      return { mailer, seen };
    };
    const run = async (who: Owner, template: string, mailer: MailProvider, extra: { broker?: CredentialVault | null; workerDb?: Db | null } = {}) => {
      const id = await queue(who, template);
      return runMailJob(
        {
          runtime: worker,
          mailer,
          templates: TEMPLATES,
          publicUrl: 'https://ludy.example',
          bounceDomain: 'in.ludy.example',
          sleep: async () => {},
          ...(extra.broker === null ? {} : { broker: extra.broker ?? vault }),
          ...(extra.workerDb === null ? {} : { workerDb: extra.workerDb ?? workerDb }),
        },
        { orgId: who.orgId, messageId: id },
      );
    };

    it('signs the follow-up with the domain key and sends it from the org when a smtp mailer, the broker and the key are all there', async () => {
      const a = await newOwner('signed');
      await verify(a, 'signed.example.com');
      const { mailer, seen } = mailerOf('smtp');
      expect(await run(a, 'meetings.followup', mailer)).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(seen).toEqual([{ fromName: 'Công ty signed', fromAddress: 'no-reply@signed.example.com', signedBy: `${materials.get(`${a.orgId}:signed.example.com`)!.dkimSelector}@signed.example.com` }]);
    });

    it('sends the follow-up from the deployment sender, with no From of its own, on every path where it cannot sign', async () => {
      const a = await newOwner('unsigned');
      const domainId = await verify(a, 'unsigned.example.com');
      const cases: Array<[string, string, { broker?: CredentialVault | null; workerDb?: Db | null }]> = [
        ['a provider mailer (SES)', 'ses', {}],
        ['a provider mailer (Postmark)', 'postmark', {}],
        ['a provider mailer (Resend)', 'resend', {}],
        ['smtp without the broker', 'smtp', { broker: null }],
        ['smtp without the worker connection', 'smtp', { workerDb: null }],
      ];
      for (const [why, name, extra] of cases) {
        const { mailer, seen } = mailerOf(name);
        expect(await run(a, 'meetings.followup', mailer, extra), why).toEqual({ action: 'recorded', outcome: 'sent', code: null });
        expect(seen, why).toEqual([{ signedBy: null }]);
      }
      // smtp with the broker but no key row for the domain (the key was lost): the same.
      await admin('DELETE FROM ludy_email.dkim_key WHERE sender_domain_id = $1', [domainId]);
      const { mailer, seen } = mailerOf('smtp');
      expect(await run(a, 'meetings.followup', mailer), 'no key row').toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(seen, 'no key row').toEqual([{ signedBy: null }]);
    });

    it('sends the follow-up from the deployment sender when the key query throws or the broker cannot open the key, and an email.* template still fails as it did', async () => {
      const a = await newOwner('keyfail');
      await verify(a, 'keyfail.example.com');
      const bound = (target: CredentialVault, key: string | symbol): unknown => {
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      };
      const brokenBroker = new Proxy(vault, {
        get: (target, key) =>
          key === 'open'
            ? () => {
                throw new Error('cannot open');
              }
            : bound(target, key),
      });
      const check = async (why: string, extra: { broker?: CredentialVault | null; workerDb?: Db | null }) => {
        const followup = mailerOf('smtp');
        expect(await run(a, 'meetings.followup', followup.mailer, extra), why).toEqual({ action: 'recorded', outcome: 'sent', code: null });
        expect(followup.seen, why).toEqual([{ signedBy: null }]);
        const campaign = mailerOf('smtp');
        expect(await run(a, 'email.test_transactional', campaign.mailer, extra), `${why}, email.*`).toEqual({ action: 'recorded', outcome: 'failed', code: 'DKIM_KEY_OPEN_FAILED' });
        expect(campaign.seen, `${why}, email.*`).toEqual([]);
      };
      await check('the broker cannot open the key', { broker: brokenBroker });
      // The key query throws: the worker login loses its right to run the key function for this one check (the mail worker reads the operator's mail switch through the same connection first, so a closed connection would fail too early).
      const keyFunction = 'ludy_email.dkim_key_get(uuid, uuid)';
      await admin(`REVOKE EXECUTE ON FUNCTION ${keyFunction} FROM ludy_worker`);
      try {
        await check('the key query throws', {});
      } finally {
        await admin(`GRANT EXECUTE ON FUNCTION ${keyFunction} TO ludy_worker`);
      }
    });

    it('drops a From address that is not backed by a signature, whatever template sets it', async () => {
      const a = await newOwner('addronly');
      const { mailer, seen } = mailerOf('smtp');
      expect(await run(a, 'x.test_address_only', mailer)).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(seen).toEqual([{ signedBy: null }]);
    });

    it('leaves a template that sets only a display name as it was: no domain is named, so nothing waits for a signature', async () => {
      const a = await newOwner('nameonly');
      const { mailer, seen } = mailerOf('resend');
      expect(await run(a, 'sign.test_name_only', mailer)).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(seen).toEqual([{ fromName: 'Công ty hiển thị', signedBy: null }]);
    });

    it('leaves an email.* template as it was: its own From is kept signed or not', async () => {
      const a = await newOwner('emailstyle');
      await verify(a, 'emailstyle.example.com');
      const keep = { fromName: 'Công ty emailstyle', fromAddress: 'no-reply@emailstyle.example.com' };
      const signedSelector = `${materials.get(`${a.orgId}:emailstyle.example.com`)!.dkimSelector}@emailstyle.example.com`;
      const provider = mailerOf('resend');
      expect(await run(a, 'email.test_transactional', provider.mailer)).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(provider.seen).toEqual([{ ...keep, signedBy: null }]);
      const smtp = mailerOf('smtp');
      expect(await run(a, 'email.test_transactional', smtp.mailer)).toEqual({ action: 'recorded', outcome: 'sent', code: null });
      expect(smtp.seen).toEqual([{ ...keep, signedBy: signedSelector }]);
    });
  });
});
